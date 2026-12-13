// What each role may attempt, mirrored from backend/src/authz/policy.ts so the UI does not offer
// actions the backend will refuse. These are hints for showing or hiding controls ONLY: the
// backend (and the database's RLS policies) decide, and the UI must still handle 403/404/422.
// test/contract.test.ts compares this table with the backend source.
import type { Role } from './constants'
import type { ContactField, User } from './types'

export type Action =
  | 'contact.read'
  | 'contact.create'
  | 'contact.update'
  | 'contact.reassign'
  | 'contact.history.read'
  | 'upload.read'
  | 'upload.create'
  | 'pitch.read'
  | 'pitch.write'
  | 'user.read'
  | 'user.manage'
  | 'team.read'
  | 'team.manage'
  // Stage 4 (migration 0009)
  | 'contact.delete'
  | 'contact.restore'
  | 'contact.transfer'
  | 'contact.handover'
  | 'contact.export'
  | 'contact.import'
  | 'audit.read'

const ALLOWED: Readonly<Record<Role, ReadonlySet<Action>>> = {
  member: new Set<Action>([
    'contact.read', 'contact.create', 'contact.update', 'contact.history.read',
    'upload.read', 'pitch.read', 'user.read', 'team.read',
    'contact.import',
  ]),
  ed: new Set<Action>([
    'contact.read', 'contact.create', 'contact.update', 'contact.reassign', 'contact.history.read',
    'upload.read', 'upload.create', 'pitch.read', 'pitch.write', 'user.read', 'team.read',
    'contact.delete', 'contact.transfer', 'contact.export', 'contact.import',
  ]),
  admin: new Set<Action>([
    'contact.read', 'contact.create', 'contact.update', 'contact.reassign', 'contact.history.read',
    'upload.read', 'upload.create', 'pitch.read', 'pitch.write', 'user.read', 'user.manage',
    'team.read', 'team.manage',
    'contact.delete', 'contact.restore', 'contact.transfer', 'contact.handover', 'contact.export',
    'contact.import', 'audit.read',
  ]),
}

export function can(role: Role, action: Action): boolean {
  return ALLOWED[role].has(action)
}

/** C2: fields a member may change on their own contacts. */
export const MEMBER_EDITABLE_CONTACT_FIELDS = [
  'status', 'followUpDate', 'notes', 'interviewMode', 'hrCount', 'transport', 'internship', 'address',
] as const satisfies readonly ContactField[]

/** EDs and admins may also change the identifying fields. The owner changes only by reassignment. */
export const STAFF_EDITABLE_CONTACT_FIELDS = [
  ...MEMBER_EDITABLE_CONTACT_FIELDS, 'hrName', 'company', 'phone', 'email',
] as const satisfies readonly ContactField[]

export function editableContactFields(role: Role): readonly ContactField[] {
  return role === 'member' ? MEMBER_EDITABLE_CONTACT_FIELDS : STAFF_EDITABLE_CONTACT_FIELDS
}

/** Q-3: statuses only an admin may set or clear (backend authz/policy.ts ADMIN_ONLY_STATUSES). */
export const ADMIN_ONLY_STATUSES = ['Blacklisted'] as const

const adminOnly = (s: string | null | undefined) => s != null && (ADMIN_ONLY_STATUSES as readonly string[]).includes(s)

/** Whether `role` may move a contact from status `from` (null: a new contact) to `to`. */
export function canChangeStatus(role: Role, from: string | null, to: string): boolean {
  if (role === 'admin') return true
  return from === null ? !adminOnly(to) : adminOnly(from) === adminOnly(to)
}

/** The statuses to offer `role` for a contact now in status `from` (always including `from`). */
export function statusChoices<S extends string>(role: Role, from: S, all: readonly S[]): S[] {
  return all.filter((s) => s === from || canChangeStatus(role, from, s))
}

/*
 * Ownership and target rules the backend applies on top of the table above (authz/policy.ts):
 *  - create: a member owns what they create; an ED must name an active MEMBER of their own team;
 *    an admin an active member or ED.
 *  - reassign: members cannot; an ED only to an active member of their team (never themselves
 *    or another ED); an admin to any active member or ED.
 *  - upload records: an ED only for an active member of their team; an admin for an active
 *    member or ED.
 *  - users and teams: only admins change them; a team's ED cannot be deactivated, demoted or
 *    moved (assign the team another ED first); an admin cannot demote or deactivate themselves.
 */

/** Who signed in, as far as the owner rules below need it. */
export interface OwnerActor {
  id: string
  role: Role
  teamId: string | null
}

/**
 * The users an actor may make the owner of a contact (create with ownerId, or reassign), from the
 * users the actor can see. Mirrors assertContactOwner: an ED picks an active member of their own
 * team; an admin an active member or ED; a member nobody (they own what they create and cannot
 * reassign). A hint for dropdowns only: the backend checks again.
 */
export function assignableOwners<U extends Pick<User, 'id' | 'role' | 'teamId' | 'isActive'>>(actor: OwnerActor, users: readonly U[]): U[] {
  if (actor.role === 'admin') return users.filter((u) => u.isActive && (u.role === 'member' || u.role === 'ed'))
  if (actor.role === 'ed') return users.filter((u) => u.isActive && u.role === 'member' && actor.teamId !== null && u.teamId === actor.teamId)
  return []
}
