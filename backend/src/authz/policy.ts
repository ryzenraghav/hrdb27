import { ForbiddenError, UnprocessableError } from '../lib/httpErrors.js';
import type { Actor, Role } from './actor.js';

/**
 * HRDB authorization rules for the backend (B4). They refuse early, with a clear 403, before any
 * SQL runs. They do NOT replace the database: row visibility, team membership and ownership are
 * enforced again by RLS policies and triggers (migrations 0004-0005), which remain the authority
 * on data relationships. Every rule here mirrors one there.
 */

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
  | 'contact.delete'    // R14: ED own team, admin
  | 'contact.restore'   // Q-5: admin
  | 'contact.transfer'  // selected contacts: ED within their team, admin across teams
  | 'contact.handover'  // all of one person's contacts (Q-15): admin
  | 'contact.export'    // R14: ED own team, admin all or one team; members never
  | 'contact.import'    // member for themselves, ED for their team, admin for anyone
  | 'audit.read';       // admin

const ALLOWED: Readonly<Record<Role, ReadonlySet<Action>>> = {
  member: new Set<Action>([
    'contact.read', 'contact.create', 'contact.update', 'contact.history.read',
    'upload.read', 'pitch.read', 'user.read', 'team.read',
    'contact.import',
  ]),
  ed: new Set<Action>([
    'contact.read', 'contact.create', 'contact.update', 'contact.reassign', 'contact.history.read',
    // Phase 2 decision (2026-12-13): EDs read the HR pitch but do not write it; admins only.
    'upload.read', 'upload.create', 'pitch.read', 'user.read', 'team.read',
    'contact.delete', 'contact.transfer', 'contact.export', 'contact.import',
  ]),
  admin: new Set<Action>([
    'contact.read', 'contact.create', 'contact.update', 'contact.reassign', 'contact.history.read',
    'upload.read', 'upload.create', 'pitch.read', 'pitch.write', 'user.read', 'user.manage',
    'team.read', 'team.manage',
    'contact.delete', 'contact.restore', 'contact.transfer', 'contact.handover', 'contact.export',
    'contact.import', 'audit.read',
  ]),
};

export function can(actor: Actor, action: Action): boolean {
  return ALLOWED[actor.role].has(action);
}

export function assertCan(actor: Actor, action: Action): void {
  if (!can(actor, action)) throw new ForbiddenError();
}

// --- Contact fields (decision C2) -------------------------------------------------------------

/** Fields a member may change on their own contacts. */
export const MEMBER_EDITABLE_CONTACT_FIELDS = [
  'status', 'followUpDate', 'notes', 'interviewMode', 'hrCount', 'transport', 'internship', 'address',
] as const;

/** EDs and admins may also change the identifying fields. The owner changes only by reassignment. */
export const STAFF_EDITABLE_CONTACT_FIELDS = [
  ...MEMBER_EDITABLE_CONTACT_FIELDS, 'hrName', 'company', 'phone', 'email',
] as const;

export type ContactField = (typeof STAFF_EDITABLE_CONTACT_FIELDS)[number];

export function editableContactFields(role: Role): readonly ContactField[] {
  return role === 'member' ? MEMBER_EDITABLE_CONTACT_FIELDS : STAFF_EDITABLE_CONTACT_FIELDS;
}

export function assertEditableContactFields(actor: Actor, fields: readonly string[]): void {
  const allowed: readonly string[] = editableContactFields(actor.role);
  const refused = fields.filter((f) => !allowed.includes(f));
  if (refused.length > 0) {
    throw new ForbiddenError('field_not_editable', `Your role cannot change: ${refused.join(', ')}`);
  }
}

// --- Admin-only statuses (decision Q-3, defect D-2) --------------------------------------------

/** Statuses only an admin may set or clear. Migration 0008's trigger enforces the same rule. */
export const ADMIN_ONLY_STATUSES = ['Blacklisted'] as const;

const adminOnly = (status: string | null | undefined): boolean =>
  status != null && (ADMIN_ONLY_STATUSES as readonly string[]).includes(status);

/**
 * Q-3: only an admin may create a contact as Blacklisted, change a status to Blacklisted, or change
 * it from Blacklisted to anything else. `from` is the current status (null when creating); `to` is
 * the requested one (undefined when the status is not being changed). Every other transition is
 * left to the existing rules.
 */
export function assertStatusChangeAllowed(actor: Actor, from: string | null, to: string | undefined): void {
  if (to === undefined || actor.role === 'admin') return;
  if (from === null ? adminOnly(to) : adminOnly(from) !== adminOnly(to)) {
    throw new ForbiddenError('blacklist_admin_only', 'Only an admin can set or clear Blacklisted');
  }
}

// --- Owners and recipients (decisions C1, C3) -------------------------------------------------

/** A user row as the actor can see it (through RLS); null when it does not exist or is hidden. */
export interface UserFacts {
  readonly id: string;
  readonly role: Role;
  readonly teamId: string | null;
  readonly isActive: boolean;
}

/**
 * Who may own a contact the actor creates or reassigns:
 *  - member: only themselves, and only when creating (C1);
 *  - ED: an active MEMBER of the ED's own team; never themselves or another ED (C3);
 *  - admin: any active member or ED.
 * `target` must come from a lookup made as the actor, so an invisible user is simply null.
 */
export function assertContactOwner(actor: Actor, target: UserFacts | null, mode: 'create' | 'reassign'): void {
  if (actor.role === 'member') {
    if (mode === 'reassign') throw new ForbiddenError();
    if (target?.id !== actor.userId) {
      throw new ForbiddenError('owner_not_allowed', 'Members can create contacts only for themselves');
    }
    return;
  }
  if (target === null || !target.isActive) {
    throw new UnprocessableError('invalid_owner', 'The owner must be an active member');
  }
  if (actor.role === 'ed') {
    if (target.role !== 'member' || actor.teamId === null || target.teamId !== actor.teamId) {
      throw new UnprocessableError('invalid_owner', 'EDs can assign contacts only to active members of their own team');
    }
    return;
  }
  if (target.role !== 'member' && target.role !== 'ed') {
    throw new UnprocessableError('invalid_owner', 'The owner must be an active member or ED');
  }
}

/**
 * Who may receive an upload: an ED picks an active member of their own team; an admin any active
 * member or ED (the database accepts the same, plus an ED's own uploads, which the backend does
 * not offer).
 */
/**
 * Whose contacts an import creates (Stage 4): a member imports only for themselves; an ED and an
 * admin follow the upload-recipient rule. Migration 0009's uploads policy enforces the same.
 */
export function assertImportRecipient(actor: Actor, target: UserFacts | null): void {
  assertCan(actor, 'contact.import');
  if (actor.role === 'member') {
    if (target?.id !== actor.userId) throw new ForbiddenError('recipient_not_allowed', 'Members can import contacts only for themselves');
    return;
  }
  assertUploadRecipient(actor, target);
}

export function assertUploadRecipient(actor: Actor, target: UserFacts | null): void {
  assertCan(actor, 'upload.create');
  if (target === null || !target.isActive) {
    throw new UnprocessableError('invalid_recipient', 'The recipient must be an active member');
  }
  if (actor.role === 'ed') {
    if (target.role !== 'member' || actor.teamId === null || target.teamId !== actor.teamId) {
      throw new UnprocessableError('invalid_recipient', 'EDs can upload only for active members of their own team');
    }
    return;
  }
  if (target.role !== 'member' && target.role !== 'ed') {
    throw new UnprocessableError('invalid_recipient', 'The recipient must be an active member or ED');
  }
}
