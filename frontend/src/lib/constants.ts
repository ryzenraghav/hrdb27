// ─────────────────────────────────────────────────────────────
// SHARED CONSTANTS — must match the backend exactly. Sources:
//   statuses, sorts, follow-up windows, field values: backend/src/modules/contacts/contacts.schemas.ts
//   interview mode / transport: also the contacts CHECK constraints in the database
//   roles: backend/src/authz/actor.ts and the user_role enum
//   page sizes: the list schemas (contacts, users, uploads)
// test/contract.test.ts compares these lists with the backend source.
// ─────────────────────────────────────────────────────────────

// The exact ten statuses (the contact_status enum). `as const` makes TypeScript
// treat these as fixed values, so a typo like "Email Sent" becomes an error.
export const STATUSES = [
  'Not contacted',
  'Email sent',
  'Awaiting response',
  'Call postponed',
  'Accepted invite',
  'Called declined',
  'Emailed declined',
  'Wrong number',
  'Not reachable',
  'Blacklisted',
] as const

export type Status = (typeof STATUSES)[number]

export const DEFAULT_STATUS: Status = 'Not contacted'

// Status groups are used for charts (one colour per group).
export const STATUS_GROUPS = [
  { key: 'not_started', label: 'Not started', color: '#94a3b8', statuses: ['Not contacted'] },
  { key: 'in_progress', label: 'In progress', color: '#3b82f6', statuses: ['Email sent', 'Awaiting response', 'Call postponed'] },
  { key: 'accepted', label: 'Accepted', color: '#10b981', statuses: ['Accepted invite'] },
  { key: 'declined', label: 'Declined', color: '#f59e0b', statuses: ['Called declined', 'Emailed declined'] },
  { key: 'unreachable', label: 'Unreachable', color: '#a855f7', statuses: ['Wrong number', 'Not reachable'] },
  { key: 'blacklisted', label: 'Blacklisted', color: '#ef4444', statuses: ['Blacklisted'] },
] as const satisfies ReadonlyArray<{ key: string; label: string; color: string; statuses: readonly Status[] }>

export type StatusGroupKey = (typeof STATUS_GROUPS)[number]['key']

export function groupOf(status: Status) {
  return STATUS_GROUPS.find((g) => (g.statuses as readonly Status[]).includes(status))!
}

// Tailwind classes for the little coloured status pill.
export const STATUS_BADGE: Record<Status, string> = {
  'Not contacted': 'bg-slate-100 text-slate-700 ring-slate-200',
  'Email sent': 'bg-blue-50 text-blue-700 ring-blue-200',
  'Awaiting response': 'bg-sky-50 text-sky-700 ring-sky-200',
  'Call postponed': 'bg-indigo-50 text-indigo-700 ring-indigo-200',
  'Accepted invite': 'bg-emerald-50 text-emerald-700 ring-emerald-200',
  'Called declined': 'bg-amber-50 text-amber-800 ring-amber-200',
  'Emailed declined': 'bg-orange-50 text-orange-800 ring-orange-200',
  'Wrong number': 'bg-purple-50 text-purple-700 ring-purple-200',
  'Not reachable': 'bg-fuchsia-50 text-fuchsia-700 ring-fuchsia-200',
  Blacklisted: 'bg-red-50 text-red-700 ring-red-200',
}

// Contact field values the backend accepts (and the database CHECK constraints enforce).
export const INTERVIEW_MODES = ['Online', 'Offline'] as const
export const TRANSPORTS = ['None', 'Own', 'Required'] as const

export type InterviewMode = (typeof INTERVIEW_MODES)[number]
export type Transport = (typeof TRANSPORTS)[number]

// Contact list options (GET /api/contacts).
export const CONTACT_SORTS = ['updatedAt', 'createdAt', 'followUpDate', 'hrName', 'company', 'status'] as const
export type ContactSort = (typeof CONTACT_SORTS)[number]

export const SORT_ORDERS = ['asc', 'desc'] as const
export type SortOrder = (typeof SORT_ORDERS)[number]

/** By today in Asia/Kolkata: overdue = before today (any status); next7 = after today up to +7; none = no date. */
export const FOLLOW_UP_WINDOWS = ['overdue', 'today', 'next7', 'none'] as const
export type FollowUpWindow = (typeof FOLLOW_UP_WINDOWS)[number]

/** Default and largest pageSize per paginated list. */
export const PAGE_LIMITS = {
  contacts: { default: 50, max: 100 },
  users: { default: 50, max: 200 },
  uploads: { default: 50, max: 100 },
} as const

export const ROLES = ['member', 'ed', 'admin'] as const
export type Role = (typeof ROLES)[number]

export const ROLE_LABEL: Record<Role, string> = {
  member: 'Member',
  ed: 'ED',
  admin: 'Admin',
}
