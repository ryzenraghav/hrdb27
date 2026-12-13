// Contacts and their status history — backend/src/modules/api.routes.ts (contacts section).
// Every function returns the backend's response body unchanged.
//
// Stage 4 (migration 0009) adds: soft deletion and admin restore, bulk transfers and handover
// (preview, then commit with the preview's token), CSV export, and CSV import (preview, then
// commit with the token and an import key). Not offered: permanent deletion, undoing an import
// (Q-48), Excel or Google Sheets import, a recent-activity feed (history is per contact).
//
// Imports use explicit .ts extensions so the module can be unit-tested with plain Node.
import { http } from './http.ts'
import type {
  Contact,
  ContactCreateInput,
  ContactListQuery,
  ContactPatch,
  CsvFile,
  DeletedContact,
  ExportRequest,
  ImportPreview,
  ImportResult,
  ItemList,
  Paginated,
  StatusHistoryEntry,
  TransferPreview,
  TransferRequest,
  TransferResult,
} from '../lib/types'

const path = (id: string) => `/api/contacts/${encodeURIComponent(id)}`

/** GET /api/contacts — search, filter, sort and page what the caller can see (member: own; ED: team; admin: all). */
export function listContacts(query: ContactListQuery = {}, signal?: AbortSignal): Promise<Paginated<Contact>> {
  return http.get<Paginated<Contact>>('/api/contacts', { query: { ...query }, signal })
}

/** GET /api/contacts/:id — 404 if it does not exist or the caller may not see it. */
export function getContact(id: string, signal?: AbortSignal): Promise<Contact> {
  return http.get<Contact>(path(id), { signal })
}

/** GET /api/contacts/:id/history — oldest first. */
export function getContactHistory(id: string, signal?: AbortSignal): Promise<ItemList<StatusHistoryEntry>> {
  return http.get<ItemList<StatusHistoryEntry>>(`${path(id)}/history`, { signal })
}

/**
 * POST /api/contacts — 201 with the new contact.
 * A member creates for themselves; an ED or admin must pass ownerId (see lib/permissions.ts).
 * A phone or email already in HRDB is 409 duplicate_contact (phones compared in canonical form).
 */
export function createContact(input: ContactCreateInput): Promise<Contact> {
  return http.post<Contact>('/api/contacts', input)
}

/**
 * PATCH /api/contacts/:id — only the fields given change. Members may send only
 * MemberContactPatch fields (anything else is 403 field_not_editable). The owner changes only
 * through reassignContact. A status change adds a history entry automatically.
 *
 * `version` is the contact's version as the caller last read it (D-3). If someone saved the
 * contact since, nothing is changed and the call fails with 409 `version_conflict`: reload the
 * contact (getContact) and let the user apply their change to the latest version.
 * Only an admin may set or clear Blacklisted (403 `blacklist_admin_only`, Q-3).
 */
export function updateContact(id: string, version: number, patch: ContactPatch): Promise<Contact> {
  return http.patch<Contact>(path(id), { version, ...patch })
}

/** D-3: the newer of the contact the page passed in and the copy reloaded after a 409. */
export function newestContact(given: Contact | null | undefined, reloaded: Contact | null): Contact | null {
  if (!given) return null
  return reloaded && reloaded.id === given.id && reloaded.version > given.version ? reloaded : given
}

/** True for the error updateContact gives when the contact changed since it was read. */
export function isVersionConflict(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { status?: unknown }).status === 409
    && (e as { code?: unknown }).code === 'version_conflict'
}

/** POST /api/contacts/:id/reassign — EDs and admins only; one contact per call. */
export function reassignContact(id: string, ownerId: string): Promise<Contact> {
  return http.post<Contact>(`${path(id)}/reassign`, { ownerId })
}

// ── Stage 4: deletion (soft), transfers, export, import ──

/**
 * POST /api/contacts/:id/delete (ED: own team; admin: any). A soft deletion: the contact and its
 * history are kept but hidden from everyone, and its phone and email are free again (Q-5). Needs
 * the version last read (409 version_conflict) and a 3-500 character reason (Q-50). A Blacklisted
 * contact is never deleted (409 blacklisted_not_deletable, Q-4).
 */
export function deleteContact(id: string, version: number, reason: string): Promise<{ id: string; deleted: true }> {
  return http.post<{ id: string; deleted: true }>(`${path(id)}/delete`, { version, reason })
}

/**
 * POST /api/contacts/:id/restore (admin). 409 restore_conflict while the phone or email is in use again.
 * Stage 7: 409 restore_owner_inactive when the old owner is no longer an active member or ED; pass
 * `ownerId` to restore it to another active member or ED in the same step.
 */
export function restoreContact(id: string, ownerId?: string): Promise<Contact> {
  return http.post<Contact>(`${path(id)}/restore`, ownerId === undefined ? {} : { ownerId })
}

/** GET /api/contacts/deleted (admin, Q-29): newest deletion first. */
export function listDeletedContacts(query: { page?: number; pageSize?: number } = {}, signal?: AbortSignal): Promise<Paginated<DeletedContact>> {
  return http.get<Paginated<DeletedContact>>('/api/contacts/deleted', { query: { ...query }, signal })
}

/** POST /api/contacts/transfers/preview (ED, admin; handover: admin). Changes nothing. */
export function previewTransfer(request: TransferRequest): Promise<TransferPreview> {
  return http.post<TransferPreview>('/api/contacts/transfers/preview', request)
}

/**
 * POST /api/contacts/transfers — all or nothing. `token` is the preview's; if anything changed
 * since (409 transfer_stale) nothing moves: preview again. A reason is required for a handover
 * and for moves across teams (422 reason_required, Q-13).
 */
export function commitTransfer(
  request: TransferRequest,
  token: string,
  options: { reason?: string; deactivateFrom?: boolean } = {},
): Promise<TransferResult> {
  const body: Record<string, unknown> = { ...request, token }
  if (options.reason) body.reason = options.reason
  if (request.kind === 'handover' && options.deactivateFrom) body.deactivateFrom = true
  return http.post<TransferResult>('/api/contacts/transfers', body)
}

/** POST /api/contacts/export (ED: own team; admin: all or one team). Recorded in the audit log. */
export function exportContacts(request: ExportRequest): Promise<CsvFile> {
  return http.post<CsvFile>('/api/contacts/export', request)
}

/** GET /api/contacts/import/template — the template's header row. */
export function getImportTemplate(signal?: AbortSignal): Promise<CsvFile> {
  return http.get<CsvFile>('/api/contacts/import/template', { signal })
}

export interface ImportFile {
  csv: string
  fileName: string
  /** Members may omit it (themselves); EDs and admins name the member. */
  forMemberId?: string
}

/** POST /api/contacts/import/preview — each row's outcome; nothing is saved. Rate-limited (429). */
export function previewImport(file: ImportFile): Promise<ImportPreview> {
  return http.post<ImportPreview>('/api/contacts/import/preview', { ...file })
}

/**
 * POST /api/contacts/import — imports the valid, new rows (Q-25). `importKey` is generated once
 * per confirmed import (newImportKey); sending the same key again returns the first result.
 */
export function commitImport(file: ImportFile, token: string, importKey: string): Promise<ImportResult> {
  return http.post<ImportResult>('/api/contacts/import', { ...file, token, importKey })
}

/** A fresh import key (a random UUID). Keep it for retries of the same confirmed import. */
export function newImportKey(): string {
  return globalThis.crypto.randomUUID()
}
