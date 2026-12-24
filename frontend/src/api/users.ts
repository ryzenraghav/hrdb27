// Users — backend/src/modules/api.routes.ts (users section). Responses are returned unchanged.
// Visibility (RLS): a member sees themselves, an ED their team (inactive members included),
// an admin everyone. Only admins create or change users.
// Not offered by the backend: deleting users (deactivate with isActive: false instead).
import { http } from './http.ts'
import type { CsvFile, MemberImportPreview, MemberImportResult, Paginated, User, UserCreateInput, UserListQuery, UserPatch } from '../lib/types'

const path = (id: string) => `/api/users/${encodeURIComponent(id)}`

/** GET /api/users — paginated (default 50, max 200), fixed order: role, name, email. */
export function listUsers(query: UserListQuery = {}, signal?: AbortSignal): Promise<Paginated<User>> {
  return http.get<Paginated<User>>('/api/users', { query: { ...query }, signal })
}

/** Most pages listAllUsers fetches before giving up (200 users a page: 10,000 users). */
const MAX_PAGES = 50

/**
 * Every user matching the query that the caller can see, fetched page by page (200 a page) through
 * GET /api/users. For dropdowns (owner pickers, filters); the backend still scopes the rows.
 */
export async function listAllUsers(query: Omit<UserListQuery, 'page' | 'pageSize'> = {}, signal?: AbortSignal): Promise<User[]> {
  const users: User[] = []
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await listUsers({ ...query, page, pageSize: 200 }, signal)
    users.push(...res.items)
    if (page >= res.page.totalPages) break
  }
  return users
}

/** GET /api/users/:id — 404 if it does not exist or the caller may not see it. */
export function getUser(id: string, signal?: AbortSignal): Promise<User> {
  return http.get<User>(path(id), { signal })
}

/** POST /api/users (admin) — 201. Only members get a teamId here; an ED joins a team through the team endpoints. */
export function createUser(input: UserCreateInput): Promise<User> {
  return http.post<User>('/api/users', input)
}

/** PATCH /api/users/:id (admin). Deactivating a user ends all their sessions. */
export function updateUser(id: string, patch: UserPatch): Promise<User> {
  return http.patch<User>(path(id), patch)
}

/**
 * POST /api/admin-replacements (admin) — Q-18: HRDB always has exactly two active admins, so an
 * admin is never added, removed, demoted or deactivated on their own (those requests get 409
 * admin_replacement_required). This swaps the OTHER admin for an active member (or an active ED
 * who leads no team) in one transaction; the outgoing admin is deactivated and signed out.
 * Errors: 403 cannot_demote_self, 404, 409 not_an_active_admin / invalid_replacement / admin_invariant.
 */
export function replaceAdmin(outgoingAdminId: string, replacementUserId: string): Promise<{ outgoing: User; replacement: User }> {
  return http.post<{ outgoing: User; replacement: User }>('/api/admin-replacements', { outgoingAdminId, replacementUserId })
}

// Bulk member import (admin) — backend/src/modules/users/memberImport.service.ts.

/** GET /api/users/import/template — the header row (name, email). */
export function getMemberImportTemplate(signal?: AbortSignal): Promise<CsvFile> {
  return http.get<CsvFile>('/api/users/import/template', { signal })
}

export interface MemberImportFile {
  csv: string
  fileName: string
}

/** POST /api/users/import/preview — checks every row for one team; nothing is saved. Rate-limited (429). */
export function previewMemberImport(teamId: string, file: MemberImportFile): Promise<MemberImportPreview> {
  return http.post<MemberImportPreview>('/api/users/import/preview', { teamId, csv: file.csv, fileName: file.fileName })
}

/**
 * POST /api/users/import — adds every row as a member of the team, or nobody. `token` is the preview's.
 * Errors: 409 import_changed / import_has_errors / email_taken / team_full (nobody was added: preview again).
 */
export function commitMemberImport(teamId: string, file: MemberImportFile, token: string): Promise<MemberImportResult> {
  return http.post<MemberImportResult>('/api/users/import', { teamId, csv: file.csv, fileName: file.fileName, token })
}
