// Upload records — backend/src/modules/api.routes.ts (upload records section).
// A record says who uploaded a file for whom, with row counts. The backend does NOT read files or
// create contacts from them (D10): the page parses the file, creates each contact with
// api/contacts.ts createContact, then records the totals here.
// Not offered by the backend: CSV/XLSX import, upload preview or commit, editing or deleting a record.
import { http } from './http.ts'
import type { Paginated, UploadListQuery, UploadRecord, UploadRecordCreateInput } from '../lib/types'

const path = (id: string) => `/api/uploads/${encodeURIComponent(id)}`

/** GET /api/uploads — newest first (member: for them; ED: their team; admin: all). */
export function listUploads(query: UploadListQuery = {}, signal?: AbortSignal): Promise<Paginated<UploadRecord>> {
  return http.get<Paginated<UploadRecord>>('/api/uploads', { query: { ...query }, signal })
}

/** GET /api/uploads/:id — 404 if it does not exist or the caller may not see it. */
export function getUpload(id: string, signal?: AbortSignal): Promise<UploadRecord> {
  return http.get<UploadRecord>(path(id), { signal })
}

/** POST /api/uploads (ED, admin) — 201. Members cannot record uploads. */
export function createUploadRecord(input: UploadRecordCreateInput): Promise<UploadRecord> {
  return http.post<UploadRecord>('/api/uploads', input)
}
