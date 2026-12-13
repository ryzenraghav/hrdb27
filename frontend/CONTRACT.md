# HRDB — Frontend ↔ Backend Contract (for Raghav)

The functions in `src/api/` call the HRDB backend's `/api` and `/auth` routes through `src/api/http.ts`; the backend's OpenAPI document (`/docs/json`, outside production) is the authoritative contract.
**Pages never touch data directly**, so nothing else should need to change.

If you rename a table or column, update it in **`src/lib/types.ts`** and **`src/lib/constants.ts`**: those two files are the single source of truth on the frontend.

---

## 1. Tables (your names; columns the frontend expects)

| Table | Columns |
|---|---|
| `users` | id, name, email, role (`member` / `ed` / `admin`), team_id (null for admin), is_active |
| `teams` | id, name, ed_id |
| `contacts` | id, owner_id, hr_name, phone, email, company, interview_mode, hr_count, transport, internship, address, status, follow_up_date (date), created_by, created_at, updated_at |
| `contact_history` | id, contact_id, old_status, new_status, note, changed_by, changed_at — **append-only** |
| `contact_transfers` | id, contact_id, from_owner_id, to_owner_id, transferred_by, transferred_at |
| `upload_transfers` | id, uploaded_by, target_owner_id, file_name, added, skipped, errors, created_at |
| **`hr_pitch`** ⚠️ missing from your list | id, title, body, display_order, updated_by, updated_at |

Notes:
- `phone` is stored **cleaned**: 10 digits, no spaces/dashes/`+91`. `email` stored lowercase. Both need a **unique index** (email unique where not null).
- Team is **derived**: contact → owner_id → users.team_id. No team column on contacts.
- Reassignments are written to `contact_transfers`. The detail page shows them in the history timeline as "Reassigned from A to B".

## 2. Fixed values

**Statuses** (stored exactly as written; default `Not contacted`):
`Not contacted`, `Email sent`, `Awaiting response`, `Call postponed`, `Accepted invite`, `Called declined`, `Emailed declined`, `Wrong number`, `Not reachable`, `Blacklisted`

**Dropdowns** (⚠️ please confirm the real values):
- interview_mode: `Online`, `Offline`, `Hybrid`
- transport: `Provided`, `Not provided`
- internship: `Yes`, `No`
- hr_count: integer ≥ 1, default 1

**Required fields:** hr_name, phone, company.

## 3. Operations the frontend calls

| File | Function | Input → Output | Suggested backend |
|---|---|---|---|
| `api/auth.ts` | `getProfile()` | → user + `team_name` | `auth.getUser()` + select from `users` by email |
| | sign in / out | | `signInWithOAuth({ provider: 'google' })`, `signOut()`. Unknown or inactive email → "Access not granted" |
| `api/contacts.ts` | `listContacts({ search, status, owner_id, team_id, page, page_size })` | → `{ rows, total, page, page_size }`. Each row = contact + `owner_name`, `team_id`, `team_name` | select with join on users/teams, `count: 'exact'`, `.range()`. Search = hr_name / company / phone ilike |
| | `getContact(id)` | → `{ contact, history }` (history newest first, with `changed_by_name`) | not allowed → return **not found** |
| | `createContact(input, ownerId?)` | → row, or field errors | duplicate → error message **"already in HRDB"**, never the owner |
| | `updateContact(id, input)` | → row, or field errors | re-check duplicates |
| | `updateStatus(id, newStatus, note?, followUpDate?)` | → row | **RPC, one transaction**: update contact + insert contact_history |
| | `deleteContacts(ids)` | → count | ED own team / Admin only. Members cannot delete |
| | `reassignContacts(ids, toOwnerId)` | → count | **RPC, one transaction**. ED: destination must be in own team. Admin: any |
| | `handoverAll(fromId, toId)` | → count | Admin only. Moves every contact of one owner |
| | `getStatusCounts({ owner_id?, team_id? })` | → `{ counts: { [status]: n }, total }` | scoped by role |
| | `recentActivity(limit)` | → history events + hr_name, company | |
| | `dueFollowUps(today)` | → my `Call postponed` contacts with follow_up_date ≤ today | |
| | `exportContacts(teamId?)` | → rows | Member denied. ED own team. Admin all / one team |
| `api/uploads.ts` | `previewUpload(rows)` | → each row `new` / `duplicate` / `invalid` + counts | duplicates say **"Already in HRDB"** only |
| | `commitUpload(rows, fileName, targetOwnerId?)` | → `{ upload_id, added, skipped, errors }` | insert valid rows, skip duplicates (first come, first served), write `upload_transfers` |
| | `fetchGoogleSheetCsv(url)` | → CSV text | ⚠️ browser fetch may be blocked by CORS; may need a small server function |
| `api/teams.ts` | `listAssignableUsers()` | → active non-admin users I can assign to | |
| | `teamMemberCounts()` | → per member of ED's team: `{ id, name, total, counts }` | feeds ED chart |
| | `teamCounts()` | → per team: `{ id, name, total, counts }` | Admin only |
| | `listTeams()`, `listUsers()` | → teams with `ed_name`, `member_count`; users with `team_name` | |
| | `addUser`, `updateUser`, `createTeam`, `updateTeam` | → record, or field errors | Admin only |
| `api/pitch.ts` | `getPitch()` | → sections ordered by display_order | everyone |
| | `savePitch(sections)` | → sections | Admin only. Array order = display_order |

**Errors:** every error response is `{ error: { code, message, details? } }`; `src/api/http.ts` turns it into an `ApiError` (toasts show the message; forms show field errors under each field). Codes are listed in `src/lib/types.ts`.

## 4. Access rules (must be enforced in the database, the UI only hides buttons)
- Member: own contacts only. Cannot delete, reassign or export.
- ED: own contacts + contacts of members in own team. Can edit, delete, reassign within team, upload for a team member, export the team.
- Admin: everything.
- Deactivated user: denied on the next request.

## 5. Open questions
1. `hr_pitch` table: please add it.
2. Real values for interview_mode / transport / internship.
3. Blacklist: the frontend treats it as **status = Blacklisted** (red badge + "Do not contact" banner; duplicate check blocks re-adding). Should only Admin be able to set it?
4. Google Sheets: fetch in the browser or on the server?
