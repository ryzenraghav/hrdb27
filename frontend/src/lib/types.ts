// ─────────────────────────────────────────────────────────────
// DATA SHAPES — one type per database table (Raghav's tables).
// Column names follow the spec; Raghav will adjust when integrating.
// ─────────────────────────────────────────────────────────────
import type { InterviewMode, Internship, Role, Status, Transport } from './constants'

/** Table: users */
export interface User {
  id: string
  name: string
  email: string
  role: Role
  team_id: string | null // admin has no team
  is_active: boolean
}

/** Table: teams */
export interface Team {
  id: string
  name: string
  ed_id: string | null
}

/** Table: contacts */
export interface Contact {
  id: string
  owner_id: string // exactly one owner; team comes from owner -> users.team_id
  hr_name: string
  phone: string
  email: string | null
  company: string
  interview_mode: InterviewMode | null
  hr_count: number
  transport: Transport | null
  internship: Internship | null
  address: string | null
  status: Status
  follow_up_date: string | null // 'YYYY-MM-DD'
  created_by: string
  created_at: string // ISO date-time
  updated_at: string
}

/** Table: contact_history (append-only status changes) */
export interface ContactHistory {
  id: string
  contact_id: string
  old_status: Status | null
  new_status: Status
  note: string | null
  changed_by: string
  changed_at: string
}

/** Table: contact_transfers (reassignment / handover log) */
export interface ContactTransfer {
  id: string
  contact_id: string
  from_owner_id: string
  to_owner_id: string
  transferred_by: string
  transferred_at: string
}

/** Table: upload_transfers (one row per upload) */
export interface UploadTransfer {
  id: string
  uploaded_by: string
  target_owner_id: string
  file_name: string
  added: number
  skipped: number
  errors: number
  created_at: string
}

/** HR pitch section — NOTE: Raghav's list has no table for this yet. */
export interface HrPitchSection {
  id: string
  title: string
  body: string // may contain {caller_name}
  display_order: number
  updated_at: string
}

// ── Shapes the frontend sends / receives (not tables) ──

/** The fields a person actually types in the Add/Edit form. */
export type ContactInput = Pick<
  Contact,
  'hr_name' | 'phone' | 'email' | 'company' | 'interview_mode' | 'hr_count' | 'transport' | 'internship' | 'address'
>

/** A contact row as shown in tables: contact + who owns it (derived, read-only). */
export interface ContactRow extends Contact {
  owner_name: string
  team_id: string | null
  team_name: string | null
}

/** One history event with the name of who made it. */
export interface HistoryEvent extends ContactHistory {
  changed_by_name: string
}

export interface ContactFilters {
  search?: string
  status?: Status | ''
  owner_id?: string
  team_id?: string
  page?: number
  page_size?: number
}

export interface Paged<T> {
  rows: T[]
  total: number
  page: number
  page_size: number
}

/** Field-level validation errors, e.g. { phone: 'already in HRDB' } */
export type FieldErrors = Partial<Record<keyof ContactInput, string>>

export type UploadRowResult =
  | { row: number; kind: 'new'; data: ContactInput }
  | { row: number; kind: 'duplicate'; data: Partial<ContactInput>; message: string }
  | { row: number; kind: 'invalid'; data: Partial<ContactInput>; message: string }

export interface UploadPreview {
  results: UploadRowResult[]
  counts: { new: number; duplicate: number; invalid: number }
}

export interface UploadSummary {
  upload_id: string
  added: number
  skipped: number
  errors: number
}

export type StatusCounts = Record<Status, number>

export interface GroupedCounts {
  id: string
  name: string
  total: number
  counts: StatusCounts
}
