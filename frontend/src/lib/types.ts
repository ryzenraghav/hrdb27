// ─────────────────────────────────────────────────────────────
// DATA SHAPES — exactly what the HRDB backend sends and accepts (camelCase).
// Source of truth: the Zod schemas in backend/src (named next to each type). The backend
// serialises every response through its schema, so no other field is ever present.
// ─────────────────────────────────────────────────────────────
import type { ContactSort, FollowUpWindow, InterviewMode, Role, SortOrder, Status, Transport } from './constants'

// ── Lists and errors ──

/** lib/listing.ts PageMeta. `page` echoes the request, even past the last page. */
export interface PageMeta {
  page: number
  pageSize: number
  /** Items matching the filters, across all pages. */
  total: number
  /** ceil(total / pageSize); 0 when nothing matches. */
  totalPages: number
}

/** Paginated lists: contacts, users, uploads. */
export interface Paginated<T> {
  items: T[]
  page: PageMeta
}

/** Unpaginated lists: teams, HR pitch, status history. */
export interface ItemList<T> {
  items: T[]
}

/** plugins/errors.ts: every error response. The client turns it into an ApiError (src/api/http.ts). */
export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown }
}

/**
 * Error codes the backend sends today, for mapping messages in the UI. Not exhaustive:
 * ApiError.code stays a string.
 */
export type KnownApiErrorCode =
  // any route
  | 'validation_failed' // 400, details: [{ path, message }]
  | 'unauthenticated' // 401
  | 'forbidden' // 403, the role may not do this
  | 'origin_not_allowed' // 403
  | 'csrf_failed' // 403
  | 'not_found' // 404, also for records the caller may not see
  | 'internal_error'
  // contacts
  | 'field_not_editable' // 403, a member changed hrName/company/phone/email
  | 'owner_not_allowed' // 403, a member named another owner
  | 'owner_required' // 422, an ED/admin created without ownerId
  | 'invalid_owner' // 422, owner or reassignment target not allowed
  | 'duplicate_contact' // 409, phone (digits) or email already in HRDB
  | 'nothing_to_change' // 422
  // users and teams
  | 'email_taken'
  | 'cannot_demote_self'
  | 'email_change_linked_account'
  | 'ed_locked'
  | 'ed_team_inconsistent'
  | 'ed_already_assigned'
  | 'invalid_team_ed'
  | 'team_name_taken'
  | 'team_full'
  // pitch and uploads
  | 'pitch_section_exists'
  | 'invalid_recipient'
  // Stage 4
  | 'version_conflict' // 409, also for deletion with a stale version
  | 'blacklisted_not_deletable' // 409, Q-4
  | 'restore_conflict' // 409, Q-5: the phone or email is in use again
  | 'transfer_stale' // 409, Q-14b: something changed since the preview
  | 'reason_required' // 422, Q-13
  | 'contacts_not_found' // 404, a selected contact is missing or outside your team
  | 'export_scope' // 403, an ED exports only their own team
  | 'import_changed' // 409, the file changed since the preview
  | 'import_key_used' // 409
  | 'import_key_conflict' // 409, Stage 6: the import key was already used for a different file
  | 'owner_inactive' // 409, Stage 6: the new owner was deactivated meanwhile
  | 'actor_not_active_admin' // 403, Stage 6: the acting admin was replaced meanwhile
  | 'recipient_not_allowed' // 403, a member imports only for themselves
  | 'rate_limited' // 429, Q-27 (Stage 7: shared by every backend instance; Retry-After)
  // Stage 7 (migration 0011)
  | 'database_busy' // 503, a lock wait or time limit: nothing changed, retry (Retry-After)
  | 'replacement_owns_contacts' // 409, Q-51: a user who owns contacts cannot become an admin
  | 'owner_not_eligible' // 409, contacts are owned only by members and EDs
  | 'restore_owner_inactive' // 409, the old owner is no longer an active member or ED: name ownerId
  | 'auth_not_configured' // 503, sign-in is not configured on the server

// ── Who did something (authz/labels.ts ActorRef, decision C10) ──

/**
 * A person is named, with an id, only when the caller may read that user. Otherwise a role
 * description with no id ('restricted'), or 'unknown' for a former user or the system.
 */
export type ActorRef =
  | { kind: 'you' | 'user'; id: string; label: string; role: Role }
  | { kind: 'restricted' | 'unknown'; id: null; label: string }

// ── Auth (modules/auth/auth.routes.ts) ──

export interface AuthUser {
  id: string
  name: string | null
  email: string
  role: Role
  teamId: string | null
}

/** GET /auth/session and POST /auth/google. */
export interface SessionResponse {
  user: AuthUser
  session: { expiresAt: string }
  /** Send back as X-CSRF-Token on POST/PUT/PATCH/DELETE. */
  csrfToken: string
}

// ── Contacts (modules/contacts/contacts.schemas.ts) ──

export interface ContactOwner {
  id: string
  name: string
}

/** ContactResponse. Dates: followUpDate is 'YYYY-MM-DD'; createdAt/updatedAt are ISO date-times. */
export interface Contact {
  id: string
  ownerId: string | null
  owner: ContactOwner | null
  hrName: string
  company: string
  /** Canonical 10 digits (Q-7, migration 0008): any accepted spelling is stored this way, so
   *  "+91 98765 43210" and "098765 43210" are the same number. Display with formatIndianPhone. */
  phone: string
  email: string | null
  /** The response schema says string; the database CHECK allows only these values. */
  interviewMode: InterviewMode | null
  hrCount: number
  /** The response schema says string; the database CHECK allows only these values (default 'None'). */
  transport: Transport | null
  internship: boolean
  address: string | null
  status: Status
  followUpDate: string | null
  notes: string | null
  /** The creator's id only when the caller may read the creator. */
  createdBy: string | null
  creator: ActorRef
  createdAt: string
  updatedAt: string
  /** D-3: changes on every save. Send it back with an edit; a stale one is 409 version_conflict. */
  version: number
}

/** ContactCreateBody (strict: any other key is a 400). Limits: hrName ≤150, company ≤200; phone: an Indian number (lib/phone.ts). */
export interface ContactCreateInput {
  hrName: string
  company: string
  phone: string
  email?: string | null
  interviewMode?: InterviewMode | null
  hrCount?: number // 1–10000
  transport?: Transport | null
  internship?: boolean
  address?: string | null
  status?: Status
  followUpDate?: string | null
  notes?: string | null
  /** C1/C3: required for EDs and admins; a member may omit it or name themselves. */
  ownerId?: string
}

/** Fields every role may change on a contact it can see (C2, MemberContactPatchBody). */
export interface MemberContactPatch {
  status?: Status
  followUpDate?: string | null
  notes?: string | null
  interviewMode?: InterviewMode | null
  hrCount?: number
  transport?: Transport | null
  internship?: boolean
  address?: string | null
}

/** StaffContactPatchBody: EDs and admins may also change the identifying fields. At least one field. */
export interface ContactPatch extends MemberContactPatch {
  hrName?: string
  company?: string
  phone?: string
  email?: string | null
}

export type ContactField = keyof ContactPatch

/** ContactListQuery. Filters only narrow what the caller can already see. */
export interface ContactListQuery {
  /** HR name, company and email; with 3+ digits also phone digits. Never notes or address. */
  q?: string
  /** One status or several (sent as a comma-separated list). */
  status?: Status | readonly Status[]
  /** Exact company name, case-insensitive. */
  company?: string
  interviewMode?: InterviewMode | 'none'
  internship?: boolean
  followUp?: FollowUpWindow
  /** 'YYYY-MM-DD', inclusive; at most 366 days apart. */
  followUpFrom?: string
  followUpTo?: string
  ownerId?: string
  teamId?: string
  sort?: ContactSort // default 'updatedAt'
  order?: SortOrder // default 'desc'
  page?: number // default 1
  pageSize?: number // default 50, max 100
}

/** HistoryEntryResponse. Oldest first. The note is written by the database ("Status changed", "Reassigned from …"). */
export interface StatusHistoryEntry {
  id: string
  oldStatus: Status | null
  newStatus: Status
  note: string | null
  changedAt: string
  changedBy: ActorRef
}

// ── Users (modules/users/users.service.ts) ──

/** UserResponse. Never includes the Google subject or session data. */
export interface User {
  id: string
  name: string | null
  email: string
  role: Role
  teamId: string | null
  isActive: boolean
  googleLinked: boolean
  createdAt: string
}

/** UserListQuery. Fixed order: role (member, ED, admin), name, email. */
export interface UserListQuery {
  /** Substring of name or email. */
  q?: string
  role?: Role
  teamId?: string
  isActive?: boolean
  page?: number // default 1
  pageSize?: number // default 50, max 200
}

/** UserCreateBody (admin). Email must be @svce.ac.in. Only members get a teamId here (C4). */
export interface UserCreateInput {
  name: string | null
  email: string
  role?: Role // default 'member'
  teamId?: string | null // default null
  isActive?: boolean // default true
}

/** UserPatchBody (admin). At least one field. */
export interface UserPatch {
  name?: string | null
  email?: string
  role?: Role
  teamId?: string | null
  isActive?: boolean
}

// ── Teams (modules/teams/teams.service.ts) ──

/** The ED is named only when the caller may read the ED's user record; members get a label. */
export type TeamLead = { kind: 'user'; id: string; label: string } | { kind: 'restricted'; id: null; label: string }

export interface Team {
  id: string
  name: string
  ed: TeamLead
  /** Active members (role member). null for members. */
  activeMembers: number | null
}

/** TeamCreateBody (admin). edId: an active ED who leads no team. */
export interface TeamCreateInput {
  name: string
  edId: string
}

/** TeamPatchBody (admin). At least one field; edId cannot be cleared. */
export interface TeamPatch {
  name?: string
  edId?: string
}

// ── Dashboard (modules/dashboard/dashboard.service.ts) ──

/** Every status, zeros included. */
export type ByStatus = Record<Status, number>
/** Same shape; the name the existing chart components use. */
export type StatusCounts = ByStatus

export type DashboardScope = 'own' | 'team' | 'all'

export interface FollowUpCounts {
  /** Before asOf, whatever the status. */
  overdue: number
  dueToday: number
  /** After asOf, up to asOf + 7. */
  next7Days: number
  unscheduled: number
}

export interface DashboardContacts {
  total: number
  byStatus: ByStatus
  followUps: FollowUpCounts
  addedInPeriod: number
}

/** One row per user of the ED's team. */
export interface DashboardTeamMember {
  id: string
  name: string | null
  role: Role
  isActive: boolean
  total: number
  overdue: number
  byStatus: ByStatus
}

/** One row per team (admin). No per-status breakdown. */
export interface DashboardTeamRow {
  id: string
  name: string
  activeMembers: number
  total: number
  overdue: number
  addedInPeriod: number
}

/** DashboardResponse. team: EDs only; teams and noTeam: admins only. */
export interface Dashboard {
  scope: DashboardScope
  /** Today in Asia/Kolkata ('YYYY-MM-DD'). */
  asOf: string
  period: { from: string; to: string }
  contacts: DashboardContacts
  team?: { members: DashboardTeamMember[] }
  teams?: DashboardTeamRow[]
  noTeam?: { total: number }
}

/** DashboardQuery: both or neither ('YYYY-MM-DD', at most 366 days). Default: the last 7 days. */
export type DashboardQuery = { from?: undefined; to?: undefined } | { from: string; to: string }

// ── HR pitch (modules/pitch/pitch.service.ts) ──

export interface PitchSection {
  id: string
  sectionTitle: string
  /** May contain {caller_name}. */
  body: string
  displayOrder: number
  updatedAt: string
}

/** PitchCreateBody (ED, admin). Title ≤200, body ≤20000, displayOrder 0–10000 (default 0). */
export interface PitchSectionCreateInput {
  sectionTitle: string
  body: string
  displayOrder?: number
}

/** PitchPatchBody (ED, admin). At least one field. */
export interface PitchSectionPatch {
  sectionTitle?: string
  body?: string
  displayOrder?: number
}

// ── Upload records (modules/uploads/uploads.service.ts) ──

/** UploadResponse. A record only: no file and no contacts are stored with it (D10). */
export interface UploadRecord {
  id: string
  fileName: string
  rowsTotal: number
  rowsAdded: number
  rowsSkipped: number
  createdAt: string
  /** Who recorded it (id only when the caller may read that user). */
  uploadedBy: string | null
  uploader: ActorRef
  /** Whom it was for. */
  forMemberId: string | null
  forMember: ActorRef | null
}

/** UploadCreateBody (ED, admin). rowsAdded + rowsSkipped must not exceed rowsTotal. */
export interface UploadRecordCreateInput {
  fileName: string
  /** ED: an active member of their team. Admin: an active member or ED. */
  forMemberId: string
  rowsTotal: number
  rowsAdded: number
  rowsSkipped: number
}

/** UploadListQuery. Newest first. from/to are IST days ('YYYY-MM-DD'). */
export interface UploadListQuery {
  forMemberId?: string
  from?: string
  to?: string
  page?: number // default 1
  pageSize?: number // default 50, max 100
}

// ── Stage 4 (migration 0009): deletion, transfers, export, import, audit ──

/** lifecycle.service.ts DeletedContactResponse (admin). */
export interface DeletedContact {
  id: string
  hrName: string
  company: string
  phone: string
  email: string | null
  status: Status
  owner: { id: string; label: string } | null
  deletedAt: string
  deletedBy: { id: string; label: string } | null
  deleteReason: string
  version: number
}

/** transfers.service.ts TransferPreviewBody. */
export type TransferRequest =
  | { kind: 'selected'; contactIds: string[]; toOwnerId: string }
  | { kind: 'handover'; fromOwnerId: string; toOwnerId: string }

export interface TransferPerson {
  id: string
  name: string
  teamId: string | null
  teamName: string | null
}

/** TransferPreviewResponse. `token` goes back with the commit. */
export interface TransferPreview {
  kind: 'selected' | 'handover'
  to: TransferPerson
  from: TransferPerson | null
  count: number
  /** Handover only: soft-deleted contacts that also move (counted from migration 0013). */
  deletedCount: number
  crossTeam: boolean
  reasonRequired: boolean
  contacts: {
    id: string
    hrName: string
    company: string
    status: Status
    owner: { id: string; name: string } | null
    teamName: string | null
    version: number
  }[]
  token: string
}

/** TransferCommitResponse. */
export interface TransferResult {
  transferId: string
  count: number
  /** Soft-deleted contacts a handover moved. */
  deletedCount: number
  toOwnerId: string
  fromDeactivated: boolean
}

/** A CSV file the backend produced (export, import template). */
export interface CsvFile {
  fileName: string
  csv: string
  rowCount: number
}

/** export.service.ts ExportBody. An ED exports their own team; an admin all or one team. */
export type ExportRequest = { scope: 'all' } | { scope: 'team'; teamId?: string }

export type ImportRowStatus = 'new' | 'invalid' | 'duplicate_in_file' | 'already_in_hrdb'

export interface ImportRowOutcome {
  row: number
  status: ImportRowStatus
  errors: { field: string | null; code: string; message: string }[]
  duplicateOfRow: number | null
  hrName: string | null
  company: string | null
  phone: string | null
}

export interface ImportTotals {
  rows: number
  new: number
  invalid: number
  duplicateInFile: number
  alreadyInHrdb: number
}

/** import.service.ts ImportPreviewResponse. Nothing is saved by a preview. */
export interface ImportPreview {
  forMemberId: string
  columns: { mapped: { column: string; header: string }[]; ignored: string[] }
  totals: ImportTotals
  rows: ImportRowOutcome[]
  token: string
}

/** ImportCommitResponse. `replayed`: this import key was committed before; nothing was imported again. */
export interface ImportResult {
  replayed: boolean
  uploadId: string
  rowsTotal: number
  rowsAdded: number
  rowsSkipped: number
  totals: ImportTotals | null
  rows: ImportRowOutcome[]
}

/** memberImport.service.ts. Any error blocks the whole file; a warning does not. */
export interface MemberImportIssue {
  field: 'name' | 'email' | 'team' | 'role' | null
  code: string
  message: string
}

export interface MemberImportRow {
  /** The line in the file (the header is line 1). */
  row: number
  name: string | null
  email: string | null
  errors: MemberImportIssue[]
  warnings: MemberImportIssue[]
}

export interface MemberImportTeam {
  id: string
  name: string
  activeMembers: number
  capacity: number
}

/** MemberImportPreviewResponse. Nothing is saved by a preview. */
export interface MemberImportPreview {
  team: MemberImportTeam
  columns: { mapped: { column: string; header: string }[]; ignored: string[] }
  totals: { rows: number; ready: number; withErrors: number; withWarnings: number }
  fileErrors: { code: string; message: string }[]
  rows: MemberImportRow[]
  canImport: boolean
  token: string
}

/** MemberImportCommitResponse. `team` is the team after the import. */
export interface MemberImportResult {
  team: MemberImportTeam
  added: number
  members: { id: string; name: string; email: string }[]
}

/** audit.service.ts AuditEventResponse (admin). */
export interface AuditEvent {
  id: string
  occurredAt: string
  actor: { kind: 'user' | 'system'; id: string | null; label: string }
  action: string
  entityType: 'user' | 'team' | 'hr_pitch_section' | 'contact' | 'transfer' | 'export' | 'upload'
  entityId: string | null
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  details: Record<string, unknown> | null
}

/** AuditListQuery. Newest first. from/to are IST days. */
export interface AuditListQuery {
  action?: string
  entityType?: AuditEvent['entityType']
  entityId?: string
  actorId?: string
  from?: string
  to?: string
  page?: number
  pageSize?: number // default 50, max 200
}
