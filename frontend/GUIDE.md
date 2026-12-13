# HRDB Frontend — Guide

## Run it
```bash
cd frontend
npm install        # first time only
npm run dev        # open http://localhost:5173 (start the backend first: it listens on 127.0.0.1:3000)
npm run build      # check everything compiles
```
Sign in with **Continue with Google** using an `@svce.ac.in` account that an Admin has added. There is no demo data: everything comes from the backend's database.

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
  api/                  ALL data access: typed calls to the backend's /api and /auth routes (http.ts)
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
`getPitch()` lives in `src/api/pitch.ts` and calls `GET /api/pitch` through `src/api/http.ts`.

## Screens
| Role | Pages |
|---|---|
| Member | Dashboard (totals, today's follow-ups, recent activity), My contacts, Contact detail + history, Upload, HR Pitch |
| ED | Team dashboard (member chart, member table, activity), Team contacts (filter by member, bulk reassign/delete, export), My contacts, Upload for any team member, HR Pitch |
| Admin | Overview (team chart, export), All contacts (filter by team/member, cross-team reassign), Users, Teams, Handover, Edit HR Pitch, Upload |

## Connecting to the backend
1. Start the backend (`backend/`, see its README); by default it listens on `http://127.0.0.1:3000`. Set `HRDB_BACKEND_ORIGIN` to use another address.
2. `npm run dev`: Vite serves the app on port 5173 and proxies `/api` and `/auth` to the backend, so the browser stays same-origin (no CORS, no keys in the frontend).
3. The session is an HttpOnly cookie the frontend never reads; `src/api/http.ts` adds the `X-CSRF-Token` header to every change and turns error bodies into `ApiError`.
4. The routes, inputs and outputs are in the backend's OpenAPI document (`/docs` and `/docs/json`, outside production).

See **CONTRACT.md** for every function's inputs and outputs.
