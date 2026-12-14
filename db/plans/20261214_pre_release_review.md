# HRDB pre-release review (14 Dec 2026)

**Branch:** `hrdb/pre-review-baseline` @ `83e3706`. All work since then is uncommitted. **Status:** review only.

Nothing was committed, pushed, deployed or applied:
- Ports 5432, 5433 and 5491 were not connected to.
- No migration ran outside the disposable clusters of the verification round.
- No `.env` or credential file was touched.

**Inputs:**
- The M-1/Q-15 verification, approved as GO (`db/plans/20261214_m1_q15_proposal.md`, section 4).
- The Phase 2 QA report (`db/plans/20261213_phase2_qa_report.md`).

---

## 1. Working-tree inventory

`git status` shows 50 entries: 36 modified tracked files and 14 untracked paths. Two of the untracked paths are folders, so the untracked paths hold 16 files.

| Area | Files | Origin |
|---|---|---|
| Migrations, rollbacks, checksums | `db/migrations/20261214_0012_hr_pitch_admin_writes.sql`, `db/migrations/20261214_0013_deactivation_requires_handover.sql`, `db/rollback/20261214_0012_…down.sql`, `db/rollback/20261214_0013_…down.sql`, `db/CHECKSUMS.sha256` | M-1/Q-15 |
| Backend source | `authz/policy.ts`, `modules/pitch/pitch.service.ts` | Phase 2 (pitch Admin-only); comment references 0012 |
| | `modules/contacts/import.service.ts` (QA-01), `modules/teams/teams.service.ts` (QA-02) | Phase 2 |
| | `modules/users/users.service.ts`, `modules/contacts/transfers.service.ts`, `db/pgErrors.ts` | Q-15 |
| | `modules/api.routes.ts`, `plugins/swagger.ts` | **mixed** (Phase 2 pitch/encoding docs + Q-15 docs) |
| Backend tests | `test/unit/{policy,stage4}.test.ts`, `test/integration/{auth,requestTransaction,transaction}.test.ts`, `test/e2e/qa_phase2.e2e.test.ts` (new), `test/helpers/migration.ts` (new) | Phase 2 |
| | `test/unit/{pgErrors,usersTeams}.test.ts` | Q-15 |
| | `test/integration/{authz,database}.test.ts`, `test/e2e/authz.e2e.test.ts` | **mixed** (0011 updates + 0012/0013) |
| Frontend | `lib/permissions.ts`, `pages/Upload.tsx`, `lib/csvEncoding.ts` (new), `test/csvEncoding.test.ts` (new), `test/helpers.test.ts` | Phase 2 (QA-01, pitch) |
| | `components/contacts/TransferDialog.tsx`, `pages/admin/Users.tsx`, `lib/types.ts`, `lib/handover.ts` (new), `test/handover.test.ts` (new) | Q-15 |
| DB test tooling | `tests/db/m1_q15/run_m1_q15_test.sh` (new), `tests/db/lib/state_pins.sql`, `tests/db/contact_ownership_0005_test.sql`, `tests/db/session_revocation_0006_test.sql`, `tests/db/stage7/run_stage7_test.sh` | M-1/Q-15 |
| | `tests/db/lib/write_matrix.sql`, `tests/db/seed/run_seed_rehearsal.sh`, `tests/db/stage8/run_release_rehearsal.sh` | **mixed** (0011 levels + 0013) |
| Release verification | `deploy/sql/verify_release.sql` | M-1/Q-15 (expects 0013) |
| Docs and plans | `database-design/OPEN_QUESTIONS.md`, `docs/pilot/ED_PILOT_GUIDE.md`, `db/plans/20261213_phase2_qa_report.md` (new), `db/plans/20261214_m1_q15_proposal.md` (new) | both |
| Superseded drafts | `db/plans/proposals/0012_hr_pitch_admin_writes/` (3 files: draft migration, draft rollback, `m1_test.sh`) | proposal phase |

The diff is 1,218 insertions and 141 deletions across the 36 tracked files, plus 3,492 lines in the 16 untracked files.

## 2. Diff review

### 2.1 Migrations, rollbacks and checksums: no defect found

**0012**
- Its body is byte-identical to the approved draft below the header. Only the STATUS and rollback/test lines differ.
- It makes three `ALTER POLICY` changes and nothing else.
- Pre-checks: one transaction, `postgres`, `begin_request` present, fingerprint 0011 = `73185b7d…`, and a refusal if 0012 is already applied (`9419917d…`).
- Post-checks:
  - the three pitch write policies are Admin-only and the table keeps exactly 4 policies;
  - every other policy is unchanged, compared row by row with a temp snapshot;
  - the fingerprint is the 0012 one;
  - `hr_pitch` privileges and both triggers are unchanged, and RLS is on.

**0012 rollback**
- It refuses while 0013 is applied (enforced order).
- It requires the 0012 fingerprint, restores the 0011 expressions and clears the comments.

**0013**
- Matches the approved design:
  - a SECURITY DEFINER trigger function with a pinned path; HRD10 counts deleted contacts too; REPEATABLE READ is refused with 55000;
  - the `BEFORE UPDATE OF is_active … WHEN (OLD.is_active AND NOT NEW.is_active)` trigger;
  - `contacts_owned_counts`, which only an Admin identity may call, with EXECUTE for `hrdb_app` only and nothing for PUBLIC.
- It takes `SHARE ROW EXCLUSIVE` on users and `SHARE` on contacts before the data pre-check, which reports counts only.
- Its post-checks cover the definer, owner and path, the privileges, the enabled trigger and an unchanged fingerprint.
- The header says release verification checks that no application trigger is disabled. That is true: `verify_release.sql` line 82 checks it.

**0013 rollback**
- Its guards require one transaction, `postgres`, and 0013 wholly applied.
- It drops the trigger and both functions, then post-checks that they are gone.

**`db/CHECKSUMS.sha256`**
- Four lines appended, plus header and comment lines.
- `sha256sum -c` passes for every line.

**Line endings**
- All four new files are LF only (0 CR bytes), like 0001–0011.
- `.gitattributes` marks `db/migrations/*.sql`, `db/rollback/*.sql` and `db/CHECKSUMS.sha256` as `-text`, so git stores and checks them out byte for byte. A fresh clone will still pass `sha256sum -c`.

**Known inconsistency (not new):** 0007–0011 are still **not** pinned in `db/CHECKSUMS.sha256` (Stage 8 gate G6). 0012/0013 are pinned while their prerequisites are not. G6 should pin 0007–0011 before G1.

### 2.2 Backend: no defect found

- **Authorization.**
  - `policy.ts` drops `pitch.write` from ED; the frontend `permissions.ts` mirrors it.
  - Members and EDs keep `pitch.read`.
  - All pitch routes and the swagger text say "admin".
- **Q-15.**
  - `updateUser` checks ownership only on an active → inactive change, after the row lock and after the existing self, admin and `ed_locked` checks, so their precedence is unchanged.
  - Before 0013 it counts visible contacts only (`deleted: null`).
  - HRD10 maps to the same 409 `owner_has_contacts`.
- **Handover** (`transfers.service.ts`).
  - The preview includes `deletedCount` and hashes it into the token.
  - `nothing_to_transfer` is raised only when both counts are 0, which fixes deleted-only handover.
  - The leftover check after the move counts deleted contacts too.
  - The commit returns `deletedCount`, and `count` may now be 0.
  - Handover stays Admin-only. `contacts_owned_counts` itself refuses non-admins with 42501.
- **QA-01** (`import.service.ts`): text containing U+FFFD or C1 controls is refused with 422 `invalid_encoding` and the first bad line; nothing is imported.
- **QA-02** (`teams.service.ts`):
  - Team names are unique ignoring case and repeated or surrounding whitespace.
  - The check runs under a transaction advisory lock, and the key is computed in SQL on both sides.
  - The JS `teamNameKey` is for display and tests only.

### 2.3 Frontend: no defect found

- **`Upload.tsx`** decodes the file's bytes with `lib/csvEncoding.ts`, never `File.text()`:
  - a BOM decides UTF-8 or UTF-16;
  - otherwise the file must be strict UTF-8;
  - otherwise it must be Windows-1252, with all five undefined bytes refused;
  - otherwise it is refused.
- A non-UTF-8 file that was decoded shows an amber notice.
- **`Users.tsx`:** on `owner_has_contacts` it shows the message and opens the handover with "Also deactivate" ticked.
  - The dialog is keyed per opening, so the preset always applies.
  - The plain "Hand over" button resets the preset to unticked.
- **`TransferDialog.tsx`:**
  - the button reads "Move N contacts and M deleted" (or "Move M deleted contacts");
  - it is enabled when the total is above 0;
  - the deleted contacts that will move are listed.

### 2.4 Tests and tooling

The test changes add checks and weaken none. The only test-side bypasses use `session_replication_role = replica` as postgres. They exist to build a state that only a superuser can still produce (an inactive owner) for the dashboard and HRD09 tests, and both are commented.

## 3. Unrelated files, temporary files, secrets, generated artifacts

| Check | Result |
|---|---|
| Secrets (password, token or API-key assignments; credentialed connection strings; private keys; Google client secrets or IDs) | **None.** The only match is the synthetic test token name pattern `'tok-<name>'` in the Stage 7 runner. |
| `.env` files | Not in the change set. `backend/.env` and `frontend/.env.local` are git-ignored and unchanged since 12–13 Dec. Only the pre-existing `*.example` files are tracked. |
| Personal data | Every email is synthetic. There are 236 at `@svce.ac.in` (`qa-*`, `m1-*` fixtures). `@example.com` and similar addresses are fixtures, and the `@gmail.com` addresses are test cases that must be refused. No real names or phone numbers appear: phones are synthetic `98765432xx`. |
| Port references | Only "never 5433" guards and documentation. Nothing connects to 5432, 5433 or 5491. |
| Generated or temporary files | None tracked or staged: no logs, dumps, `dist/` or `node_modules`. Scratch files live outside the repository. |
| Machine-specific paths | `tests/db/m1_q15/run_m1_q15_test.sh` hard-codes `REPO=C:/Users/Raghav/…`, `PGBIN` and `BACKUP` (fix P2). The Stage 7 and seed runners already had an overridable `BACKUP` default with the same path at HEAD. The superseded `db/plans/proposals/…/m1_test.sh` also hard-codes it. |
| Superseded drafts | `db/plans/proposals/0012_hr_pitch_admin_writes/` holds an unpinned migration-shaped SQL file marked "PROPOSED". It is superseded by the pinned 0012 (identical body). **Recommend not committing it** (fix P5). |

## 4. Decisions reflected in documentation

| Decision | `OPEN_QUESTIONS.md` | Other docs |
|---|---|---|
| Q-15 option (a), approved 14 Dec | **Yes**: summary row and entry, with the decision, enforcement and limits | Pilot guide: yes. Proposal and QA report: yes. **Stage 7 report (`20261213_stage7_security_hardening.md`) and Stage 8 plan (`20261213_stage8_live_pilot_release.md`) still say "undecided"** (dated reports; fix P4 adds an update note) |
| HR pitch Admin-only (Phase 2 decision 1; M-1 / 0012) | **Missing**: there is no question or decision row (fix P3) | Pilot guide: yes. QA report: yes (O-4, H.9). Proposal: yes |
| QA-01: non-UTF-8 CSV decoded or refused | not a register question (defect fix) | Pilot guide says "save as CSV (UTF-8)". QA report: yes |
| QA-02: team names unique ignoring case and spacing | not a register question (defect fix) | QA report: yes |
| 2,000-contact handover limit kept | Yes (Q-15 entry) | Pilot guide: yes. Proposal 4.4: yes |
| 0012/0013 separate; superuser bypass documented | Yes (Q-15 entry) | Proposal: yes |
| **Release runbook level** | — | **`deploy/README.md` step 6 and `deploy/rehearsal/linux_rehearsal.sh` part D still apply only 0007–0011, then run `verify_release.sql`, which now requires 0013.** Followed as written, runbook step 7 and Linux check D9 would **fail**. This is a release blocker (fix P1). |

## 5. Do the 2,000-contact limit or other limitations affect the initial seed?

**The 2,000-contact handover limit: no.** The seed inserts only 92 users and 6 teams; `hrdb_seed` has no privilege on `contacts`. The limit matters only once one person owns more than 2,000 contacts, after CSV imports, which are capped at 5,000 rows per file. Even then it only means "reduce with selected transfers first".

**Q-15 / 0013: no effect on the seed.**
- The seed creates active users only, and `is_active` is not even granted to `hrdb_seed`.
- 0013's pre-check passes trivially on the empty target.
- The seed rehearsal at `LEVEL=0013` passed 202/202, including A7.

**Ordering consequence:** G1 must apply **0007–0013** (not 0007–0011) before G2 seeds, or the seed must be re-verified at the level actually present.

**Other limitations that touch the pilot right after the seed:**
1. **Every team is full at seed time:** 84 members = 6 × 14, and Q-17's hard cap is 14.
   - Adding any member to a team is refused (`team_full`) until someone leaves.
   - Replacing a member who owns contacts is now: handover with "deactivate" (Admin), then add the new member.
2. **The pitch is empty, and after 0012 only the two Admins can write it.** The Admins should write it before EDs need it.
3. **Restoring a deleted contact to a new owner** is possible only through the API (no screen yet; already in the pilot guide).
4. **The Linux locale is untested.** Every rehearsal ran on Windows (`English_India.1252`). The Stage 8 Linux rehearsal must run on the server before G1. It needs fix P1 first. *(Update 14 Dec: passed 45/45 in a disposable Ubuntu 24.04 container after four fixes; see section 12. S5 and the server run remain.)*
5. **5491 stays at 0011.** That is expected; do not run the 0013 verifier against it.

## 6. Pre-commit fixes proposed (not made; each needs approval)

| # | Fix | Why | Effect on verified state |
|---|---|---|---|
| **P1** | `deploy/README.md` step 6: "Migrations 0007–0013". `deploy/rehearsal/linux_rehearsal.sh` part D: add 0012 and 0013 to the loop and its header line. | **Release blocker:** the runbook and the Linux rehearsal must reach the level `verify_release.sql` checks. | Docs and an untested-on-Windows Linux script. Re-run `bash -n`. The Linux run itself happens in Stage 8. |
| **P2** | `run_m1_q15_test.sh`: `REPO` derived from `$0`; `PGBIN` and `BACKUP` overridable (keep the SHA check). | Portability (Linux, other machines); no personal path baked in. | Re-run the runner once (expect 116/116). |
| **P3** | `OPEN_QUESTIONS.md`: add a decision row "HR pitch editors: Admins only (approved 13–14 Dec 2026; enforced by the backend and by migration 0012)". | The register lacks this approved decision. | Docs only |
| **P4** | One-line "Update 14 Dec 2026" notes in the Stage 7 report and the Stage 8 plan: Q-15 decided (0013); 0012 and 0013 pinned; G1 now covers 0007–0013; G7 decided, application pending. | Stale "undecided" statements in documents used for the release. | Docs only |
| **P5** | Leave `db/plans/proposals/` uncommitted (deleting it would need its own approval). Edit the two proposal-doc references (lines 11 and 37) to point at `db/migrations`. | Avoids an unpinned migration-shaped file in the repository. | Docs only |

## 7. Proposed commit plan (after P1–P5 are approved and made)

**Approach:** commit by layer, so every commit builds. Nine files mix Phase 2 and M-1/Q-15 hunks:
- `api.routes.ts`, `swagger.ts`, `transfers.service.ts`;
- `authz.test.ts`, `database.test.ts`, `authz.e2e.test.ts`;
- `write_matrix.sql`, `run_seed_rehearsal.sh`, `run_release_rehearsal.sh`.

The whole set was verified together as one state. Splitting those nine files hunk by hunk would create intermediate states that were never tested. Interactive `git add -p` is also unavailable here, so it would mean hand-edited patches.

Files are staged by explicit path, never `git add .`. Before committing, `git diff --cached --stat` is checked against the lists below.

| # | Commit | Files |
|---|---|---|
| 1 | **db: migrations 0012 (M-1) and 0013 (Q-15) with rollbacks, pinned** | the 4 migration/rollback files, `db/CHECKSUMS.sha256` |
| 2 | **backend: Phase 2 QA fixes, pitch Admin-only, Q-15 deactivation rule** | 9 backend source files + 12 backend test files (10 modified + new `qa_phase2.e2e.test.ts` and `test/helpers/migration.ts`) |
| 3 | **frontend: CSV encoding (QA-01), pitch permissions, handover after refused deactivation** | 6 modified + 4 new frontend files |
| 4 | **tests/db + deploy: 0012/0013 levels in DB suites, runners and release verification** | `tests/db/**` (7 modified + new `m1_q15/run_m1_q15_test.sh`), `deploy/sql/verify_release.sql`, and with P1 `deploy/README.md` and `deploy/rehearsal/linux_rehearsal.sh` |
| 5 | **docs: Q-15 and pitch decisions, pilot guide, Phase 2 QA report, M-1/Q-15 record, pre-release review** | `OPEN_QUESTIONS.md`, `ED_PILOT_GUIDE.md`, the 3 new plan docs, and with P4 the Stage 7/8 notes |

**Commit purposes:**
1. Commit 1 adds the reviewed, checksum-pinned schema changes, which are inert until applied. Its message records "NOT applied to any kept database".
2. Commit 2 covers:
   - QA-01: the server refuses mis-decoded text;
   - QA-02: case-insensitive team names;
   - pitch writes Admin-only in the API;
   - Q-15: 409 `owner_has_contacts`, deleted-only handover, `deletedCount`, HRD10 mapping;
   - the 0011-level integration updates;
   - the Q-15 unit, integration and E2E tests.
3. Commit 3 is the user-facing half of QA-01, M-1 and Q-15.
4. Commit 4 contains the evidence tooling: it reproduces every number in proposal section 4.3 and makes the release checks expect 0013.
5. Commit 5 records the decisions and results.

**Checks after the last commit, and before any push:**
- `git status` shows only `db/plans/proposals/` untracked (excluded by P5; kept locally);
- `sha256sum -c db/CHECKSUMS.sha256`;
- backend `tsc --noEmit` and `npm run build`;
- frontend `tsc -b` and `npm run build`;
- unit tests: backend 628, frontend 158.

The database suites need not be re-run: the committed tree is byte-identical to the verified one, and P2 is re-run on its own.

**Every commit ends with the attribution line `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Nothing is pushed (G4).**

## 8. Validating the real 92-user, 6-team roster without touching the existing database

The real files stay outside the repository and outside OneDrive, for example in `C:\Users\Raghav\hrdb-seed\`. Nothing below connects to 5432, 5433 or 5491.

**Tier 1: offline. You run it; no database is involved.**
- Command: `python db/seed/run_seed.py check --users <users.csv> --teams <teams.txt>`.
- `check` mode reads both files and runs every structural check: UTF-8, header, line endings, blank lines and field shape.
- It prints `PREVALIDATE|OK` or each error with its line, plus both SHA-256 values. It exits before any connection.
- Record the two hashes.

**Tier 2: full rules on a disposable cluster (needs approval; real personal data enters a temporary cluster).**
1. Build a throwaway with `tests/db/lib/throwaway_cluster.sh`:
   - on a new port, for example 5495;
   - `WORK` under `%TEMP%`, outside OneDrive;
   - SCRAM passwords kept only in the run's pgpass.
2. Restore `hrdb27-pre-stage8-20261213-184330.dump` after `sha256sum -c`.
3. Create `hrdb_app` and `hrdb_login`.
4. Apply 0007–0013 with the runbook command. Each file is checked against `db/CHECKSUMS.sha256` or the Stage 7 SHA-256 list.
5. Provision `hrdb_seed` with `db/seed/provision_seed_role.sql`, with `confirm_target`/`confirm_sysid` set to the **throwaway**.
6. Run `run_seed.py dry-run` against the throwaway. It runs the database script's complete validation (92 users, 2 Admins, 6 EDs, 14 members per team, team list match, email rule, duplicates) and rolls back.
7. Optionally, run `run_seed.py live` against the throwaway with the dry-run hashes, then `verify_release.sql -v expect_seed=on`, then `remove_seed_role.sql`.
   - This proves the exact files commit cleanly at 0013.
   - It is the same sequence G2 will run.
8. Clean up: `tc_cleanup` deletes the cluster and `WORK`, server log included. Print only the `SEED|…` and `RELEASE|…` lines to the terminal; save nothing to the scratchpad or the repository.

This is best wrapped as a small reviewed script, `tests/db/seed/validate_real_roster.sh`, reusing the seed rehearsal's helpers and its log scan. I'd write it on approval, and you would run it, so the roster path never passes through me. The 92-user seed on any kept database remains gate G2.

## 9. Browser verification checklist

*Update 15 Dec 2026: this checklist was run with approval on a throwaway stack at 0013 with synthetic data; results and findings are in section 13. The checklist below is kept as written.*

**Setup**
- Use an isolated stack: a throwaway cluster at **0013** plus the dev backend and frontend on non-default ports.
- `DATABASE_URL` and `LOGIN_DATABASE_URL` point at the throwaway.
- Users are synthetic, and sessions are minted with `login_google` as in the Phase 2 QA browser pass. No real Google account, no real data.
- Prepare 3 users: Admin, ED of team A, Member of team A. Also prepare one Member who owns contacts, and one who owns only soft-deleted contacts.

### Admin
| # | Step | Expected |
|---|---|---|
| A1 | `/admin/users`: deactivate a member who owns active contacts | Red toast "This person owns N contacts … cannot be deactivated (Q-15)…". The handover dialog opens with that person as source and **Also deactivate ticked**. The user stays Active. |
| A2 | In that dialog, pick a receiver and give a reason; preview, then confirm | Button "Move N contacts". Toast "Handed over N contacts and deactivated the user". The user shows Deactivated. The contacts appear under the receiver. |
| A3 | A member who owns active **and** deleted contacts: deactivate | Message counts both ("N contacts and M deleted contacts"). The preview lists the deleted ones as moving. The button reads "Move N contacts and M deleted". |
| A4 | A member who owns **only** deleted contacts: click **Hand over** (not deactivate) | Preview allowed (it used to be "owns no contacts"). Button "Move M deleted contacts". With "Also deactivate", the user ends Deactivated. |
| A5 | Deactivate a member who owns nothing | Succeeds directly, as before; their sessions are signed out. |
| A6 | Deactivate the team's ED; deactivate or demote an Admin | `ed_locked` / `admin_replacement_required` messages, **not** `owner_has_contacts` (precedence unchanged). |
| A7 | Open **Hand over** from the row button, close it, then trigger A1 on someone else | The row-button handover opens **unticked**; the refusal path opens **ticked**. |
| A8 | `/admin/deleted`: restore a contact whose owner is inactive | "owner inactive" message (no UI to choose a new owner; known limitation). *15 Dec: confirmed; workaround found, see BV-05.* |
| A9 | `/admin/pitch`: add, edit and delete a section | Works. "Last edited by" shows the Admin. *15 Dec: the edits work, but no screen shows "Last edited by"; see BV-02.* |
| A10 | `/admin/teams`: create "QA Team X" then " qa  team x " | Second refused: "A team with this name already exists". Renaming to a case variant of another team is refused too. |
| A11 | `/admin/audit` | `user.updated` and `contacts.handed_over` rows for A2. No row for the refused A1. |

### ED (team A)
| # | Step | Expected |
|---|---|---|
| E1 | `/pitch` | Reads the pitch; no add, edit or delete controls. |
| E2 | Navigate to `/admin/pitch` directly | Redirected or forbidden; no editor. |
| E3 | `/upload` for a team member: CSV saved as **CSV UTF-8** with Tamil/Hindi/accented names | Preview shows the text exactly; import succeeds; contact detail shows identical text. |
| E4 | `/upload`: same data saved as Excel **CSV (Comma delimited)** (Windows-1252) | Amber notice that the file was read as Windows-1252. Accented Latin letters preview correctly. Tamil/Hindi letters cannot be in such a file, because Excel already replaced them with "?". Check the notice's advice. |
| E5 | `/upload`: a file already containing "Ren�" (U+FFFD), or a UTF-16 file without a BOM | Refused before anything is sent, with "save as CSV UTF-8" advice; nothing imported. |
| E6 | `/ed/contacts`: selected transfer within the team | Works as before. The ED has no Handover action and no user deactivation. |

### Member
| # | Step | Expected |
|---|---|---|
| M1 | `/pitch` | Read-only. |
| M2 | `/upload` for self: E3–E5 again | Same outcomes. The recipient is fixed to self. |
| M3 | After A2 hands this member's contacts away, in a still-open tab | Next request is 401: signed out (session revoked on deactivation). |
| M4 | No admin or ED routes | `/admin/*` and `/ed/*` redirect. |

**Also check:**
- the browser console shows no errors on each page;
- no response body contains tokens or hashes (as in Phase 2);
- a laptop width of 1280 px, and the QA-03 narrow Users table (known, deferred).

## 10. Verdict

**Ready for review, not yet ready to commit:**
- **P1 must be fixed** before any release step: the runbook and the Linux rehearsal stop at 0011 while the verifier requires 0013.
- P2–P5 are small hygiene and documentation fixes.
- With P1–P5 made, the commit plan in section 7 can proceed on your approval.

Still open, each needing its own approval:
- G6: pin 0007–0011.
- Applying 0007–0013 to any kept database (G1).
- Tier 2 roster validation.
- The seed itself (G2).
- Push (G4), and Stage 8 as a whole.

---

## 11. Corrections applied (approved 14 Dec 2026: P1–P4, P5 as a commit exclusion)

| # | Change | Files |
|---|---|---|
| P1 | **Runbook**: new step 5a checks the migration files before applying them (`sha256sum -c db/CHECKSUMS.sha256`; 0007–0011 against the hashes recorded in the Stage 8 plan, still unpinned, G6). Step 6 now applies 0007 → 0013 one at a time, in order. Step 7 states that the verifier requires 0013 (32 checks). Recovery lists the rollback order 0013 → 0007 and what the 0013 and 0012 rollbacks re-open. "Backup taken at 0011 or later" needs `hrdb_login`. **Linux rehearsal, part D**: new D4 verifies the copied files against `db/CHECKSUMS.sha256` and **stops** on a mismatch. D5–D11 apply 0007–0013 in order; after the first failure the rest are not attempted and are marked FAIL. D12 is `verify_release` and D13 the `hrdb_login` connection limit (renumbered from D9/D10; nothing referenced the old numbers). | `deploy/README.md`, `deploy/rehearsal/linux_rehearsal.sh` |
| P2 | `REPO` is derived from the script's location. `PGBIN`, `BACKUP`, `PORT` and `WORK` are documented, overridable environment variables with the previous values as defaults; `BACKUP` defaults to `$HOME/hrdb27-backups/…`. **The backup SHA-256 stays fixed and is always checked**, so another path must hold the same bytes. New guards stop the run if the repository or `psql` is missing. `WORK` is created only after the guards, so a refused run leaves nothing behind. | `tests/db/m1_q15/run_m1_q15_test.sh` |
| P3 | New **Q-60 "Who writes the HR Pitch": Admins only, approved 2026-12-14**, as a register row and a full entry. The entry separates application approval (implemented), database approval (0012 implemented and pinned) and application of 0012 (not done; G1). The Q-15 entry gained the same "implementation approved, migration not applied" statement. | `database-design/OPEN_QUESTIONS.md` |
| P4 | Dated "Update 2026-12-14" notes, with the 13 Dec text kept as the record. **Stage 7**: top note plus inline notes on the findings table and blocker 3. **Stage 8**: top note (G1 now applies 0007 → 0013; G6 still 0007–0011; G7 decided, application under G1; the Linux rehearsal is still needed) plus inline notes on C17, G1 Operation and Verification, G7 and R2. Both say explicitly that **implementation approval is not application approval**. | `db/plans/20261213_stage7_security_hardening.md`, `db/plans/20261213_stage8_live_pilot_release.md` |
| P5 | `db/plans/proposals/` is excluded from all five commits and kept locally, untracked. The proposal doc's two references now point to `db/migrations/…` and note that the drafts are superseded and not committed. | `db/plans/20261214_m1_q15_proposal.md` |

### 11.1 Verification after the corrections (14 Dec 2026, disposable clusters only)

| Check | Result | Exit |
|---|---|---|
| M-1/Q-15 runner after P2 (port 5486) | **116/116**; `verify_release` 32/32 | 0 |
| P2 refusals: `PGBIN=/nonexistent`; `BACKUP=` a different file | `STOP\|no psql in PGBIN`; `STOP\|backup missing or not the approved file`; no folder left behind | 2, 2 |
| Linux part D emulation (port 5488; Windows throwaway; migration list taken from `linux_rehearsal.sh` itself) | **15/15**. List is 0007–0013 in order. A tampered 0013 copy fails the D4 checksum step. D5–D11 apply. D12 `verify_release` OK 32/32. D13 connection limit 5. Control: a database stopped at 0011 (the old step 6) **fails** `verify_release` (26/32): 5 checks fail because 0012/0013 are missing, and 1 only because the control database is not named `hrdb27`. | 0 |
| Release rehearsal (port 5475/3975) | **48/48** | 0 |
| `bash -n`: `linux_rehearsal.sh`, `run_m1_q15_test.sh`, Stage 7, seed and release runners | OK | 0 each |
| `sha256sum -c db/CHECKSUMS.sha256` | **16/16 OK** | 0 |
| 0007–0011 vs the hashes in the Stage 8 plan | all 5 match (still unpinned) | — |
| Backend unit / `tsc --noEmit` / build / oxlint | 628/628 / clean / clean / 2 warnings (pre-existing) | 0 / 0 / 0 / 0 |
| Frontend tests / `tsc -b` / oxlint | 158/158 / clean / 9 warnings (pre-existing) | 0 / 0 / 0 |
| **Full Linux rehearsal** (`linux_rehearsal.sh` on Ubuntu 24.04) | **NOT RUN.** It needs a disposable Ubuntu machine, or Docker Desktop (installed but not running), plus downloads of the image, PGDG, Node and Caddy. It remains required before G1 (Stage 8 R4). | — *Update 14 Dec: run afterwards with approval; 45/45, see section 12.* |

### 11.2 Final commit plan (verified against the working tree)

The 54 planned files equal the working tree's changed and new files exactly, with no duplicates. The working tree has 57 files; the 3 extra are the excluded `db/plans/proposals/` drafts. No `.env` file is in any commit.

| # | Commit | Count | Files |
|---|---|---|---|
| 1 | db: migrations 0012 (M-1) and 0013 (Q-15) with rollbacks, pinned | 5 | the four 20261214 migration and rollback files, `db/CHECKSUMS.sha256` |
| 2 | backend: Phase 2 QA fixes, pitch Admin-only, Q-15 deactivation rule | 21 | 9 `backend/src/**` + 12 `backend/test/**` (10 modified, plus `qa_phase2.e2e.test.ts` and `helpers/migration.ts`) |
| 3 | frontend: CSV encoding (QA-01), pitch permissions, handover after refused deactivation | 10 | 6 modified, plus `lib/csvEncoding.ts`, `lib/handover.ts`, `test/csvEncoding.test.ts`, `test/handover.test.ts` |
| 4 | tests/db + deploy: 0012/0013 in the database suites, runners, release verification and runbook | 11 | 7 modified `tests/db/**` + `tests/db/m1_q15/run_m1_q15_test.sh` + `deploy/sql/verify_release.sql`, `deploy/README.md`, `deploy/rehearsal/linux_rehearsal.sh` |
| 5 | docs: Q-15 and Q-60 decisions, pilot guide, QA report, M-1/Q-15 record, pre-release review, Stage 7/8 updates | 7 | `OPEN_QUESTIONS.md`, `ED_PILOT_GUIDE.md`, `20261213_phase2_qa_report.md`, `20261214_m1_q15_proposal.md`, `20261214_pre_release_review.md`, `20261213_stage7_security_hardening.md`, `20261213_stage8_live_pilot_release.md` |

**Not done, each needing its own approval:**
- the commits and the push (G4);
- pinning 0007–0011 (G6);
- applying 0007–0013 to any kept database (G1);
- the full Linux rehearsal; *(update 14 Dec: done in a disposable container, 45/45, section 12; S5 with systemd and the run on the server remain)*
- the browser UI checks (section 9 checklist on an isolated stack at 0013; not run since the Phase 2 fixes, and never for the Q-15 handover flow); *(update 15 Dec: run on a throwaway stack with synthetic data, section 13)*
- Tier 2 roster validation;
- the seed (G2);
- Stage 8.

---

## 12. Full Ubuntu 24.04 rehearsal (14 Dec 2026)

Run with approval in a **disposable Docker container** (bridge network, no published ports, no mounts, not privileged),
from a `git archive` of HEAD `3945905` plus the fixes below, with the verified schema-only backup (0 rows). Ports 5432,
5433 and 5491 were never contacted; no kept database, seed or roster data was used. Each container was removed
afterwards, and the user's own Docker containers and images were left as they were.

| Item | Result |
|---|---|
| OS / PostgreSQL | Ubuntu **24.04.5 LTS** / PostgreSQL **19.0** (PGDG `19.0-2.pgdg24.04+1`, stable); Node v22.24.0; Caddy v2.11.9 |
| **Final result (run 3)** | **45/45, exit 0** (`--no-systemd`) |
| Release rehearsal on Linux (A1) | **48/48** |
| Release verification (D12) | **32/32** at release level 0013 |
| Backup verification (A2 live backup, B5 nightly backup) | **VERIFY\|OK** both |
| Checksums (D4) | **16/16** |
| Runs | 1: **40/45** (A1, A2, B5, H3, P1 failed); 2: **44/45** (A2); 3: **45/45** |
| S5 systemd unit hardening | **NOT RUN**: a container has no systemd. Outstanding on a real VM or the server. |

**Fixes (approved; uncommitted, 24 lines added, 8 removed):**

| Finding | Cause | Fix |
|---|---|---|
| A1, A2, B5 (run 1) | `tests/db/lib/throwaway_cluster.sh` did not set `unix_socket_directories`; an unprivileged user cannot create the lock file in `/var/run/postgresql` | On Linux only, `-c unix_socket_directories='$WORK'` (the private work folder); Windows unchanged |
| H3 (run 1) | `deploy/Caddyfile`: `header @index` is matched on the request path before `try_files`, so deep links got no `Cache-Control: no-cache` | `@notassets not path /assets/*` gets `no-cache`; `/assets/*` stays immutable |
| P1 (run 1) | False positive: the word "password" in the template's comments | `linux_rehearsal.sh`: non-comment lines must not mention a password or put one in a URL, **and** no real password from the password file may appear anywhere in the file (stricter than before) |
| A2 (run 2) | `scripts/db/schema_fingerprint.sql` sorted four text keys by the database collation; Windows and Linux order `pgp_pub_decrypt(…)` / `pgp_pub_decrypt_bytea(…)` differently (17 of 48 positions), although all 48 functions were identical | `COLLATE "C"` on exactly the four text sort keys (constraints, triggers, functions, column grants); keys of type `name` already sort in C order; `data_digest.sql` and `inventory.sql` unchanged; no allowed difference added |

**Regression and evidence:**
- **Recorded fingerprints unchanged:** on a Windows throwaway (port 5487), the fixed script's output is **byte-identical** to the committed script's at 0006 and at 0013. The backup's `.expect` (dated 13 Dec 18:43) and `db/evidence/baseline/fingerprint-post-0005-0006.txt` were not regenerated.
- **Windows regression:** `verify_backup.sh` on the approved backup `VERIFY|OK`; release rehearsal 48/48 (exit 0 each).
- **Docker note:** Docker Desktop first failed to start (stale socket files in `%LOCALAPPDATA%\Docker\run`); it ran after the user restarted it. "Reset to factory defaults" was not used.

**Still outstanding, each needing its own approval:** S5 and a rehearsal on the provisioned server (with systemd) before G1; browser UI checks; real roster validation (Tier 2); committing the four fixes; G0, G1 (0007–0013), G2 (seed), G3, G4 (push), G5, G6 (pin 0007–0011); Stage 8.

*Update 15 Dec 2026: the four fixes were committed in `fdd68f9` (not pushed), and the browser UI checks were run (section 13).*

---

## 13. Browser UI validation (15 Dec 2026)

Run with approval on a **throwaway stack** with **synthetic data only** (`bv-*@svce.ac.in` users, contact phones `91000001xx`–`91000007xx` and the pilot CSVs' `90000000xx`, emails `@example.org`). No real accounts, roster or Google sign-in were used. Ports 5432, 5433 and 5491 were never contacted, and no kept database was touched.

**Setup**
- **Database:** throwaway PostgreSQL 19 on 127.0.0.1:**5489**, built with `tests/db/lib/throwaway_cluster.sh` from the approved schema-only backup (SHA checked). Then `provision_hrdb_login.sql` and migrations 0007 → 0013, each in one transaction. `verify_release` **32/32** before fixtures.
- **App:** backend (port **3989**) and Vite (port **5174**) ran from a `git archive` copy of HEAD `fdd68f9` outside the repository. The copy had no `.env`, and its `node_modules` were junctions to the repository's. Every database setting was passed explicitly.
- **Fixture:** 2 Admins, 2 EDs with teams A and B, 1 free ED, and Members:
  - A1, owning contacts;
  - A2, owning active and deleted contacts;
  - A3, owning only deleted contacts;
  - A4, owning nothing;
  - B1.
- **Sessions:** minted through `hrdb_auth.login_google` as `hrdb_login`; the cookie was set by script, since Google cannot run locally. `127.0.0.1` and `localhost` gave two separate cookie jars, so two users could be signed in at once.
- **CSV files:** served from the copy and attached to the page's file input by script, so the app's own decoding path ran.
- **Browser:** the desktop app's built-in browser.
- **Direct database changes (throwaway only):**
  - S5: expired one session;
  - A8: gave one deleted contact an inactive owner, a state 0013 makes unreachable in the app.

**Result: 50 checks. 44 PASS, 2 PARTIAL, 4 NOT TESTED, 0 FAIL.** Five UI findings are below (BV-01 to BV-05); none was fixed.

| Area | Checks | Result |
|---|---|---|
| Sign-in and sessions | S1 sign-in page, S2 role routing (Member, ED, Admin), S3 sign-out and Back, S4 sign out everywhere, S5 expired session in an open tab | PASS. S1: the only outside request is Google Fonts (in `index.html`, allowed by the CSP). S4: there is no "sign out everywhere" control in the UI; `POST /auth/logout-all` was called directly, and the other tab was signed out. |
| S6 storage and cookie | storage empty; no token in bodies | PARTIAL: the HttpOnly flag of a **server-issued** cookie cannot be checked without Google sign-in (covered by backend E2E). |
| Member | M1 pitch read-only, M2 uploads (E3–E5 for self), M3 signed out after handover, M4 admin and ED routes, T4 other team's contact by URL, Member export | PASS. M2: Tamil, Hindi and accented names stored byte-identical (md5 of the stored values = the source). M3: next request 401, "Your session has ended". |
| ED | E1, E2, E3–E5 (recipient picker lists team A members only), E6 | PASS. ED pitch write and `scope: all` export are refused with 403. |
| CSV (pilot 3–6) | U1 template, U2 preview saves nothing, U3 mixed file reasons, U4 commit once and idempotent replay, U5 BOM, U6 a 0x81 byte | PASS. U1 checked through the API (the Download button was not clicked, to write no file). U4: replay with the same import key gives `replayed: true` and adds 0. |
| Export (pilot 9) | U7 | PASS: team-only, deleted contacts excluded, `=1+1` exported as `'=1+1`, BOM; ED B sees only team B. |
| Contacts (pilot 7, 10) | C1 bulk transfer and a stale transfer; C2 duplicate phone, Blacklisted (ED refused, Admin allowed), delete with a reason, restore conflict | PASS, with **BV-01**. Delete is hidden for a Blacklisted contact. |
| Handover and deactivation (Q-15) | A1–A7, A8 | PASS, with **BV-03**, **BV-04** and **BV-05**. A6 was also checked with the ED owning a contact: still `ed_locked`, not `owner_has_contacts`. A2: session revoked as `user_inactive` in the database. |
| Pitch | A9 | PARTIAL: add, edit (with `{caller_name}`) and delete work; `updated_by` is recorded; **BV-02**. |
| Teams | A10 (create and rename variants), T1 ED picker, T2 move a member, T3 ED role change | PASS: 409 "A team with this name already exists" for " qa  team x " and "QA TEAM X". |
| Audit (pilot 11) | A11, AU1 | PASS: every action has an actor and time; no row for refused actions; no phones or emails in any row; the type filter and Details work (Details include `deleted_contacts_moved`). Single reassignment and status changes are in `status_history` by design (QA O-3). Minor: the list summary of a handover omits the deleted count ("0 contact(s)" for A4). |
| Cross-cutting | D1 dashboards, X1 console, X2 no tokens or hashes in bodies, X3 widths | PASS. X1: only "Failed to load resource" lines for the 4xx responses the tests provoked. X3: QA-03 is visible at 1280 px too (role select reads "Membe"); at 1024 px the table scrolls inside its card and Hand over is clipped. |
| Not tested | Google sign-in (pilot 1), Admin replacement (pilot 12), the 2,000-contact handover limit, the report-only CSP (Stage 8 R6) | NOT TESTED: Google is not available locally; the two optional tests were not approved for this run; the CSP is only sent by Caddy, not by the Vite dev server. |

**Findings (none fixed; each needs its own decision):**

| ID | Severity | Finding | Where |
|---|---|---|---|
| BV-01 | Low (UX) | After `409 transfer_stale` the dialog sets the error, then `loadPreview` clears it at once and re-previews, so the user sees a refreshed preview with no explanation. Nothing moves, so data is safe. | `frontend/src/components/contacts/TransferDialog.tsx` (lines 84–85 call `loadPreview`, which clears the error at line 62) |
| BV-02 | Low | The checklist (A9) expects "Last edited by" on the pitch. No screen shows it, and `GET /api/hr-pitch` returns no editor, although `hr_pitch.updated_by` is recorded correctly. Either drop the expectation or add the display. | pitch API and pages |
| BV-03 | Low (copy) | The deactivate confirmation still says "Their contacts stay in HRDB: reassign them from All contacts." Since Q-15 an owner cannot be deactivated without a handover. | `/admin/users` confirm dialog |
| BV-04 | Low (UX) | The ~200-character Q-15 refusal toast shows for 3.5 s, partly under the handover dialog that opens at the same moment. The toast is dark slate with a red icon. | `frontend/src/components/ui/Toast.tsx` |
| BV-05 | Low–Medium | Known limitation confirmed. Restoring a contact whose owner is inactive says "choose a new owner to restore it to", but the dialog has no owner picker; the page calls `restoreContact(id)` without `ownerId`. **Workaround:** Users → Hand over on the deactivated owner moves the deleted contact; the restore then works. Since 0013 the state arises only from deactivations made before 0013. | `frontend/src/pages/admin/DeletedContacts.tsx` |

**Cleanup:** backend, Vite and the cluster were stopped by PID, and the cluster folder, junctions and copy were deleted. The listening ports, `git status`, HEAD and the hashes of the 3 proposal drafts are identical to before the run, and `sha256sum -c db/CHECKSUMS.sha256` passes. `backend/.env` was not touched.

**Still outstanding:**
- decisions on BV-01 to BV-05 and QA-03;
- the four NOT TESTED items, on the deployed pilot;
- everything listed at the end of section 12.
