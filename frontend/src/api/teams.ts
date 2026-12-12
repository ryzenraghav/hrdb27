// Teams — backend/src/modules/api.routes.ts (teams section). Responses are returned unchanged.
// A member or ED sees their own team; an admin sees all. Only admins create or change teams.
// Not offered by the backend: deleting teams; a team without an ED (edId is required).
import { http } from './http.ts'
import type { ItemList, Team, TeamCreateInput, TeamPatch } from '../lib/types'

const path = (id: string) => `/api/teams/${encodeURIComponent(id)}`

/** GET /api/teams — not paginated, ordered by name. */
export function listTeams(signal?: AbortSignal): Promise<ItemList<Team>> {
  return http.get<ItemList<Team>>('/api/teams', { signal })
}

/** GET /api/teams/:id — 404 for any team outside the caller's scope. */
export function getTeam(id: string, signal?: AbortSignal): Promise<Team> {
  return http.get<Team>(path(id), { signal })
}

/** POST /api/teams (admin) — 201. Sets the team's ED and the ED's team together. */
export function createTeam(input: TeamCreateInput): Promise<Team> {
  return http.post<Team>('/api/teams', input)
}

/** PATCH /api/teams/:id (admin) — rename and/or change the ED. */
export function updateTeam(id: string, patch: TeamPatch): Promise<Team> {
  return http.patch<Team>(path(id), patch)
}
