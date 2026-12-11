# HRDB — Bulk Upload Database Workflow

Covers CSV, Excel (.xlsx) and Google Sheets uploads by Members (own list), EDs (self or any member of own team) and the Admin (anyone).

**Golden rule:** nothing touches `contacts` until the user confirms, and the confirm step is a single transaction. A failed, abandoned or half-processed upload can never corrupt or partially change existing contacts.

---

## 1. Overview

```mermaid
sequenceDiagram
    autonumber
    actor U as Uploader (Member / ED / Admin)
    participant FE as Frontend
    participant API as Backend / DB API
    participant DB as PostgreSQL

    U->>FE: Choose file or paste Sheets link, pick target (ED/Admin)
    FE->>FE: Parse file (PapaParse / SheetJS), Sheets link fetched as CSV ⚠Q-28
    FE->>API: create_upload(idempotency_key, target, source, file_name, mapping)
    API->>DB: INSERT uploads (state = staging) — or return existing row for same key
    loop chunks of ≤ 500 rows
        FE->>API: stage_upload_rows(upload_id, rows[ {row_number, raw} ])
        API->>DB: INSERT upload_rows ON CONFLICT (upload_id, row_number) DO NOTHING
    end
    FE->>API: validate_upload(upload_id)
    API->>DB: map → clean → validate → in-file dupes → HRDB dupes, update counts, state = validated
    API-->>FE: Preview: N new, E errors (row-level), D already in HRDB, F repeated in file
    U->>FE: Confirm import
    FE->>API: commit_upload(upload_id)
    API->>DB: ONE TRANSACTION: lock upload, insert valid rows ON CONFLICT DO NOTHING, record outcomes, state = committed
    API-->>FE: Summary: "48 added, 2 skipped"
```

## 2. State machine (`uploads.state`)

```mermaid
stateDiagram-v2
    [*] --> staging: create_upload
    staging --> staging: stage_upload_rows (more chunks)
    staging --> validated: validate_upload
    validated --> staging: change mapping / re-stage (optional ⚠Q-23)
    validated --> validated: validate_upload again (re-check before commit)
    validated --> committed: commit_upload (single transaction)
    staging --> cancelled: cancel_upload
    validated --> cancelled: cancel_upload
    staging --> expired: expiry job (expires_at passed)
    validated --> expired: expiry job
    staging --> failed: mark_upload_failed (parse/validation error)
    validated --> failed: mark_upload_failed (commit transaction rolled back)
    committed --> [*]
    cancelled --> [*]
    expired --> [*]
    failed --> [*]
```

Terminal states (`committed`, `cancelled`, `expired`, `failed`) never change again — enforced by a guard trigger on `uploads`. A retry after `failed` is a **new** upload (new idempotency key), which is safe because already-imported rows will simply show as "already in HRDB".

## 3. Step-by-step database behaviour

### Step 1 — Create the upload (`api.create_upload`)
Inputs: `idempotency_key`, `target_owner_id`, `source_type`, `file_name` / `source_url`, `file_sha256`, `column_mapping`.

1. Caller must be active (`app.current_user_id()` not null).
2. `app.can_assign_to(target_owner_id)` must be true:
   - Member → target must be self.
   - ED → target must be self or an active user of own team.
   - Admin → any active Member/ED.
3. `INSERT … ON CONFLICT (idempotency_key) DO NOTHING`, then return the row with that key. If the existing row belongs to a different user → error (keys are not shareable).
4. Optional: if a committed upload by the same user has the same `file_sha256`, return a warning flag "this file was already uploaded on <date>" (informational only).

### Step 2 — Stage rows (`api.stage_upload_rows`)
- Accepts a chunk: `[{row_number, raw_data}]`. Chunks keep each request small for large files (a 5,000-row file = 10 requests).
- **[R2]** Locks the upload row (`FOR UPDATE`) first. Upload must be in `staging` and owned by the caller.
- `INSERT INTO upload_rows … ON CONFLICT (upload_id, row_number) DO NOTHING` → re-sending a chunk after a network error can't create duplicates.
- Hard limit per upload (proposed 5,000 rows ⚠ Q-22) checked here; exceeding it → `failed` with a clear message.
- `rows_total` updated.

### Step 3 — Field mapping
- The template has the exact column names (spec "Upload template"). The proposed mapping is: exact template headers map automatically; common aliases (e.g. "HR Name", "Name", "Mobile", "Phone Number", "Mail") are suggested; unknown columns are ignored and reported ⚠ Q-23.
- The mapping is stored once on `uploads.column_mapping`, and applied in validation to produce `upload_rows.mapped_data`. Storing the mapping makes the result reproducible and auditable.
- Required headers missing entirely (no column for HR name, phone or company) → the whole upload fails validation with one file-level error instead of N row errors.

### Step 4 — Validate (`api.validate_upload`) — set-based SQL, one transaction
For every staged row:

| Check | Result if it fails |
|---|---|
| Required: `hr_name`, `phone`, `company` non-blank | `invalid`, error `required` on that field |
| Length limits (same as `contacts` CHECKs) | `invalid`, `too_long` |
| `app.normalize_phone(phone)` is not NULL | `invalid`, `phone_format` |
| Email (if present) passes format check | `invalid`, `email_format` |
| `interview_mode` ∈ {Online, Offline} (case-insensitive) or blank | `invalid`, `bad_option` |
| `transport` ∈ {None, Own, Required} or blank | `invalid`, `bad_option` |
| `internship` ∈ {Yes, No, true, false, blank→No} | `invalid`, `bad_option` |
| `hr_count` whole number ≥ 1, blank → 1 | `invalid`, `bad_number` |
| Same cleaned phone or email as an **earlier valid row in this file** | `duplicate_in_file` (first occurrence wins) ⚠ Q-24 |
| Same cleaned phone or email as an **existing non-deleted contact** (incl. blacklisted) | `duplicate_in_hrdb` |
| Otherwise | `valid` |

Order: validity first (an invalid row isn't checked for duplicates); then in-file duplicates using a window function over `(phone_normalized)` and `(email_normalized)` ordered by `row_number`; then HRDB duplicates.

**HRDB duplicate check runs with elevated rights** (`SECURITY DEFINER`) because the uploader's own RLS view can't see other members' contacts. It writes only the classification `duplicate_in_hrdb` — never the matched contact id, owner, or team (privacy rule: "already in HRDB" only) ⚠ Q-26 for blacklisted.

Counts (`rows_valid`, `rows_invalid`, `rows_duplicate`, `rows_duplicate_in_file`) are written to `uploads`; `state = validated`; `validated_at = now()`.

**[R2]** Validation locks the upload row (`FOR UPDATE`) first, so a late chunk, a second validate or a commit can't run at the same time and leave counts that don't match the rows. The schema CHECK `uploads_counts_ck` (valid + invalid + duplicate + duplicate-in-file = total) catches any mismatch. Validation uses the **same** normalization functions and length/option limits as the `contacts` CHECKs, so a row marked `valid` can't fail at commit unless there's a bug (then: permanent failure, see Step 5).

**Preview** = `uploads` counts + `upload_rows` of this upload (row number, mapped values, status, errors). Only the uploader, the Admin, and the ED of the target's team can read them (RLS).

Validation is **idempotent** — running it again recomputes everything from `mapped_data`, which is what you want if time has passed (someone else may have added the same HR in the meantime).

### Step 5 — Commit (`api.commit_upload`) — **one transaction**

```text
BEGIN                                    -- [R2] SET LOCAL lock_timeout = '5s', statement_timeout = '60s'
  0. [R2] pg_advisory_xact_lock(hashtext('hrdb:upload_commit'))   -- one commit at a time (Q-47)
  1. [R2] SELECT … FROM users WHERE id IN (caller, target) ORDER BY id FOR SHARE
          -- caller/target can't be deactivated, demoted or moved until this commits
  2. SELECT * FROM uploads WHERE id = $1 FOR UPDATE           -- serialize actions on this upload
  3. IF state = 'committed' → RETURN stored summary (idempotent retry, no inserts)
     IF state <> 'validated' OR expires_at < now() → ERROR
  4. Re-check caller is still active and can_assign_to(target_owner_id)
     (target may have been deactivated/moved since preview)
  5. SET LOCAL hrdb.upload_id = $1                            -- picked up by history trigger
  6. WITH ins AS (
       INSERT INTO contacts (owner_id, created_by, fields…)
         SELECT target, caller, mapped fields FROM upload_rows
         WHERE upload_id = $1 AND validation_status = 'valid'
         ORDER BY phone_normalized                             -- [R2] stable key order
       ON CONFLICT DO NOTHING                                  -- unique phone/email = first come, first served
       RETURNING id, phone_normalized)
     → history trigger writes one 'created' row per contact (upload_id set)
  7. [R2] Match inserted contacts back to staged rows by phone_normalized.
     This is unambiguous: after in-file de-duplication, at most one *valid* row per upload has a given phone.
     UPDATE upload_rows SET outcome = 'inserted', contact_id = ins.id  (joined on phone_normalized)
     UPDATE upload_rows SET outcome = 'skipped_duplicate' for valid rows with no match
       (someone added them between preview and commit) and for duplicate_* rows
     UPDATE upload_rows SET outcome = 'skipped_invalid' for invalid rows
  8. UPDATE uploads SET state = 'committed', committed_at = now(),
       rows_added = count(inserted), rows_skipped = rows_total - rows_added
COMMIT
```

- **Partial import is by design, not by accident:** valid rows are imported; invalid and duplicate rows are skipped and reported. That's what "48 added, 2 skipped" means. There is no state in which *some* valid rows were inserted and others silently lost.
- **All-or-nothing on errors:** if anything unexpected fails (a constraint, a timeout, a crash), the whole transaction rolls back: zero contacts inserted, zero history rows, upload still `validated`.
- **[R2] Retryable vs. permanent failures.** A rolled-back transaction can't record its own failure, so the backend classifies the error afterwards:
  - **Retryable** (`40001` serialization, `40P01` deadlock, `55P03` lock timeout, `57014` statement timeout, connection lost): the upload **stays `validated`**. The backend retries automatically (≤ 3, jittered), then tells the user "busy, try Confirm again". Commit is idempotent, so this is always safe.
  - **Permanent** (a CHECK/FK violation that validation should have caught, missing target): the backend calls `api.mark_upload_failed(upload_id, message)` in a *separate* transaction → `failed`. This indicates a validation bug and is logged for the developers.
- **Concurrency:** if two uploads containing the same HR commit at the same moment, the unique index guarantees one copy, owned by whoever committed first. That's the spec's "first come, first served, even at the same second". **[R2]** Two commits that overlap on *several* HRs could otherwise deadlock: each holds one HR's index entry and waits for the other's. Step 0's advisory lock runs commits one after another (each takes well under a second for a typical file). Ordering by `phone_normalized` plus automatic retry remains as a second guard (the email index can still cross-order). Alternative without the global lock: Q-47.
- **Why `ON CONFLICT DO NOTHING` without a target:** it skips a row if *either* the phone or the email index conflicts. It works even though the conflicting contact is invisible to the uploader under RLS (uniqueness is enforced below RLS).
- **History:** each created contact gets a `created` row (`new_status = not_contacted`, `to_owner_id = target`, `changed_by = uploader`, `upload_id`).

### Step 6 — Summary
Returned from `uploads`: `rows_added`, `rows_skipped`, broken down from `upload_rows.outcome`. Upload history page = `uploads` ordered by `created_at DESC` (RLS-scoped).

### Step 7 — Cancel / expire / purge
- `api.cancel_upload` → `cancelled` (staging or validated only), sets `cancelled_by` **[R2]**, takes the upload row lock first.
- Scheduled job (Supabase `pg_cron` or any external scheduler): uploads in `staging`/`validated` past `expires_at` → `expired`. **[R2]** The job selects `… FOR UPDATE SKIP LOCKED`, so it never waits on or interrupts an upload that is being committed; it runs with `hrdb.system_actor = 'expiry-job'`.
- Retention job: delete `upload_rows` (or null out `raw_data`/`mapped_data`) of terminal uploads older than N days ⚠ Q-22. The `uploads` summary and each contact's `created` history row (with `upload_id`) remain, so upload history is still answerable.

## 4. Single "add contact by hand"

Not an upload — `api.create_contact` performs: same validation rules → `INSERT` (no `ON CONFLICT`) → on unique violation return error code `already_in_hrdb` (no owner info) → history trigger writes `created`. One statement, atomic.

## 5. Failure catalogue

| Failure | Where | Effect on existing data | Recovery |
|---|---|---|---|
| Browser can't parse file | Frontend | None (nothing sent) | Fix file |
| Sheets link not public / not a sheet | Fetch step | None | Upload marked `failed` with message |
| Network drops mid-staging | Stage | None; some chunks staged | Resend chunks (idempotent by row_number) |
| Missing required column | Validate | None | `failed` (file-level error) or re-map |
| Some rows invalid | Validate | None | Preview shows row errors; user may commit the valid ones or fix and re-upload ⚠ Q-25 |
| Rows already in HRDB | Validate / commit | None | Reported as skipped |
| Target deactivated/moved after preview | Commit step 3 | None (rejected before insert) | New upload for a valid target |
| Transient DB error during commit (deadlock, timeout, lost connection) | Commit | **None**: whole transaction rolled back | **[R2]** Upload stays `validated`; automatic retry, then "Confirm again" |
| Permanent DB error during commit (constraint mismatch) | Commit | **None**: whole transaction rolled back | `failed`; developers investigate; user starts a new upload |
| Double-click / retry of commit | Commit step 1–2 | None — second call returns stored summary | — |
| User abandons preview | — | None | `expired` by job |

## 6. Why the staging table (vs. a stateless preview)

A simpler design would be "browser sends rows to `preview` (returns classification), then sends rows again to `commit`". It is rejected because:
1. The commit could include rows the user never previewed (bug or tampering).
2. Retrying a commit after a timeout can't be distinguished from a new upload.
3. Row-level outcomes ("row 17 was skipped because it was already in HRDB") would not be kept for upload history.
4. Very large files would have to be re-sent in full for commit.

## 7. Retry-safety summary

| Retried call | Why it is safe |
|---|---|
| `create_upload` | Unique `idempotency_key` returns the same upload |
| `stage_upload_rows` | Unique (`upload_id`, `row_number`) + `DO NOTHING` |
| `validate_upload` | Pure recomputation from staged data |
| `commit_upload` | Row lock + `state = committed` check returns stored summary |
| Whole upload repeated as a *new* upload | Every row is "already in HRDB" → 0 added |

## 8. Security notes specific to uploads

- `target_owner_id` and `uploaded_by` are never trusted from the request body for authorization: the function derives the caller from the session and checks `can_assign_to(target)` both at creation and at commit.
- `upload_rows` contains HR personal data; RLS restricts it to the uploader, the target's ED and the Admin, and retention purges it.
- Spreadsheet cells are stored as data only. When exported later, values starting with `=`, `+`, `-`, `@` must be escaped by the export function to prevent CSV formula injection.
- Google Sheets fetching, if done server-side, must only fetch `https://docs.google.com/spreadsheets/...` export URLs (no arbitrary URLs → no SSRF) ⚠ Q-28.

## 9. [R2] Reliability review

| Property | How it holds |
|---|---|
| No corruption of existing contacts | Uploads only ever **insert** new contacts. They never update or delete existing ones, and the insert is one transaction |
| No half-imported state | Commit is all-or-nothing; outcomes and summary are written in the same transaction as the inserts |
| Preview = what gets committed | Commit reads the staged, validated rows. The browser can't send different rows at commit time |
| Same HR from two concurrent uploads | Unique indexes guarantee one copy; the advisory lock also makes the order deterministic and deadlock-free |
| Retries | Every step is idempotent (§7); transient commit errors leave the upload committable |
| Double submit / two tabs | Upload row lock + state check |
| Target or uploader changes mid-way | Re-checked under lock at commit |
| Abandoned uploads | Expire after 24 h (Q-22); staging data purged later |
| Duplicate-check privacy | Only a classification is stored; never the matching contact or owner |

### Rollback after a successful import ("undo upload") — not in the spec · Q-48

| Option | What it does | Consequences |
|---|---|---|
| **(a) None** *(recommended)* | An imported contact is deleted individually by an ED/Admin, like any contact | Simple; matches the spec. A wrong import of 300 rows means 300 deletes, or a bulk-select delete in the UI |
| (b) Admin "undo upload" | Soft-deletes every contact created by that upload **that hasn't been touched since** (no status change, edit or reassign), in one transaction | Reverses mistakes quickly. Needs a rule for touched contacts (left alone and reported). Freed phones become addable again (Q-5). New function + `contact_history` `deleted` rows with reason "upload undone" |
| (c) Time-limited undo for the uploader | Same as (b), only within e.g. 30 minutes, by the uploader | Most convenient. Gives Members a bulk-delete power the spec withholds (Members can't delete contacts) |

### Throughput note (Q-47)
With the global advisory lock, launch day (every ED uploading 14 member lists of ~50–200 rows) runs as a queue of sub-second commits, invisible to users. If uploads ever grow to tens of thousands of rows each, switch to the alternative: parallel commits, inserts ordered by key, and deadlock retries.
