// The audit log (admin) — backend/src/modules/audit/audit.service.ts. Read only: rows are written
// by the database and by the actions they record, never through this API.
import { http } from './http.ts'
import type { AuditEvent, AuditListQuery, Paginated } from '../lib/types'

/** GET /api/audit-log — newest first; admins only (403 otherwise). */
export function listAuditEvents(query: AuditListQuery = {}, signal?: AbortSignal): Promise<Paginated<AuditEvent>> {
  return http.get<Paginated<AuditEvent>>('/api/audit-log', { query: { ...query }, signal })
}
