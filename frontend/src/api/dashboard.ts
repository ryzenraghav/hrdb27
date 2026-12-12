// Dashboard — GET /api/dashboard (backend/src/modules/dashboard/dashboard.service.ts).
// Role-scoped counts computed by the server: member "own", ED "team" (+ team.members), admin
// "all" (+ teams and noTeam). The per-team rows have no per-status breakdown, and there is no
// filter by owner: per-member status counts exist only in an ED's team.members.
import { http } from './http.ts'
import type { Dashboard, DashboardQuery } from '../lib/types'

/** from/to ('YYYY-MM-DD', IST) set the period for addedInPeriod; give both or neither. */
export function getDashboard(query: DashboardQuery = {}, signal?: AbortSignal): Promise<Dashboard> {
  return http.get<Dashboard>('/api/dashboard', { query: { ...query }, signal })
}
