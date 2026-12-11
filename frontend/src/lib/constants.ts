// ─────────────────────────────────────────────────────────────
// SHARED CONSTANTS — must match Raghav's database exactly.
// If he renames anything, change it HERE only.
// ─────────────────────────────────────────────────────────────

// The exact ten statuses from the spec. `as const` makes TypeScript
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

// Dropdown options for the contact form.
// TODO (confirm with Raghav): exact allowed values.
export const INTERVIEW_MODES = ['Online', 'Offline', 'Hybrid'] as const
export const TRANSPORT_OPTIONS = ['Provided', 'Not provided'] as const
export const INTERNSHIP_OPTIONS = ['Yes', 'No'] as const

export type InterviewMode = (typeof INTERVIEW_MODES)[number]
export type Transport = (typeof TRANSPORT_OPTIONS)[number]
export type Internship = (typeof INTERNSHIP_OPTIONS)[number]

export const ROLES = ['member', 'ed', 'admin'] as const
export type Role = (typeof ROLES)[number]

export const ROLE_LABEL: Record<Role, string> = {
  member: 'Member',
  ed: 'ED',
  admin: 'Admin',
}

// Column headers for CSV upload + the downloadable template.
export const UPLOAD_COLUMNS = [
  'hr_name',
  'phone',
  'email',
  'company',
  'interview_mode',
  'hr_count',
  'transport',
  'internship',
  'address',
] as const

export const PAGE_SIZE = 10
