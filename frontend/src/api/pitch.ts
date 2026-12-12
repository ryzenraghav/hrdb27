// HR pitch — backend/src/modules/api.routes.ts (HR pitch section). Responses are returned unchanged.
// Everyone reads; EDs and admins add, edit and delete sections one at a time.
// Not offered by the backend: replacing all sections in one call (the old savePitch); a
// reorder is a PATCH of displayOrder on each section that moved.
import { http } from './http.ts'
import type { ItemList, PitchSection, PitchSectionCreateInput, PitchSectionPatch } from '../lib/types'

const path = (id: string) => `/api/hr-pitch/${encodeURIComponent(id)}`

/** GET /api/hr-pitch — all sections by displayOrder, then title. */
export function listPitchSections(signal?: AbortSignal): Promise<ItemList<PitchSection>> {
  return http.get<ItemList<PitchSection>>('/api/hr-pitch', { signal })
}

/** POST /api/hr-pitch (ED, admin) — 201. A duplicate title is 409 pitch_section_exists. */
export function createPitchSection(input: PitchSectionCreateInput): Promise<PitchSection> {
  return http.post<PitchSection>('/api/hr-pitch', input)
}

/** PATCH /api/hr-pitch/:id (ED, admin) — only the fields given change. */
export function updatePitchSection(id: string, patch: PitchSectionPatch): Promise<PitchSection> {
  return http.patch<PitchSection>(path(id), patch)
}

/** DELETE /api/hr-pitch/:id (ED, admin) — 204. */
export function deletePitchSection(id: string): Promise<void> {
  return http.delete<void>(path(id))
}
