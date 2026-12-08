# HRDB Frontend — Guide

## Run it
```bash
cd ~/Desktop/hrdb-frontend
npm install        # first time only
npm run dev        # open http://localhost:5173
npm run build      # check everything compiles
```
Sign in with **Continue with Google**, then pick a demo account (Member / ED / Admin).
The fake data resets every time you reload the page.

## Folder map
```
src/
  main.tsx              starting point: wraps the app in providers (login + toasts)
  App.tsx               which URL shows which page, and who may open it
  index.css             colours and font (design tokens)
  lib/constants.ts      10 statuses, dropdown options, roles   ← shared with backend
  lib/types.ts          one type per database table            ← shared with backend
  lib/normalize.ts      clean phone/email for duplicate checks
  lib/csv.ts            read CSV/Excel, download CSV
  mocks/data.ts         fake users, teams, contacts
  api/                  ALL data access (mock now, Supabase later)
  context/AuthContext   who is logged in → useAuth(), useProfile()
  hooks/useAsync.ts     load data with loading/error states
  components/ui/        Button, Input, Select, Card, Modal, Toast, states
  components/contacts/  ContactTable, ContactFormModal, StatusDialog, history timeline, ManageContacts
  components/           AppShell (sidebar), SummaryCards, StatusStackedChart
  pages/                one file per screen (member/, ed/, admin/)
```

## How a page gets its data
```tsx
const { data, loading, error, reload } = useAsync(() => getPitch(), [])
if (loading) return <Spinner />
if (error) return <ErrorState message={error} onRetry={reload} />
return data.map(...)
```
`getPitch()` lives in `src/api/pitch.ts`. Today it returns fake data. When the backend is ready, only that function changes.

## Screens
| Role | Pages |
|---|---|
| Member | Dashboard (totals, today's follow-ups, recent activity), My contacts, Contact detail + history, Upload, HR Pitch |
| ED | Team dashboard (member chart, member table, activity), Team contacts (filter by member, bulk reassign/delete, export), My contacts, Upload for any team member, HR Pitch |
| Admin | Overview (team chart, export), All contacts (filter by team/member, cross-team reassign), Users, Teams, Handover, Edit HR Pitch, Upload |

## Connecting Supabase (for Raghav)
1. `npm install @supabase/supabase-js`
2. Create `.env.local` with `VITE_SUPABASE_URL=...` and `VITE_SUPABASE_ANON_KEY=...` (**never** the service-role key)
3. Create `src/lib/supabase.ts` with `createClient(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_ANON_KEY)`
4. Replace each `TODO Supabase` function body in `src/api/`. Keep the same inputs and outputs.
5. In `AuthContext.tsx`, replace `mockSignIn` with Google OAuth and listen to `supabase.auth.onAuthStateChange`.
6. Delete `src/mocks/` and `src/api/mockDb.ts` when nothing imports them, and remove the demo account picker in `pages/Login.tsx`.

See **CONTRACT.md** for every function's inputs and outputs.
