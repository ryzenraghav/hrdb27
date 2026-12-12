// Contacts and their status history — backend/src/modules/api.routes.ts (contacts section).
// Every function returns the backend's response body unchanged.
//
// Not offered by the backend, so not offered here:
//  - deleting contacts;
//  - bulk reassignment or "hand over everything" (reassign one contact at a time);
//  - CSV/XLSX import (D10: create contacts one by one, then record the upload in api/uploads.ts);
//  - export (page through listContacts);
//  - a recent-activity feed (history is per contact).
//
// Imports use explicit .ts extensions so the module can be unit-tested with plain Node.
import { http } from './http.ts'
import type {
  Contact,
  ContactCreateInput,
  ContactListQuery,
  ContactPatch,
  ItemList,
  Paginated,
  StatusHistoryEntry,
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
 * A phone (digits) or email already in HRDB is 409 duplicate_contact.
 */
export function createContact(input: ContactCreateInput): Promise<Contact> {
  return http.post<Contact>('/api/contacts', input)
}

/**
 * PATCH /api/contacts/:id — only the fields given change. Members may send only
 * MemberContactPatch fields (anything else is 403 field_not_editable). The owner changes only
 * through reassignContact. A status change adds a history entry automatically.
 */
export function updateContact(id: string, patch: ContactPatch): Promise<Contact> {
  return http.patch<Contact>(path(id), patch)
}

/** POST /api/contacts/:id/reassign — EDs and admins only; one contact per call. */
export function reassignContact(id: string, ownerId: string): Promise<Contact> {
  return http.post<Contact>(`${path(id)}/reassign`, { ownerId })
}
