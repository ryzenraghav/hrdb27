import type { Actor, Role } from '../../authz/actor.js';
import { actorLabel, type ActorLabel, type VisibleUserFacts } from '../../authz/labels.js';
import { findVisibleUser, requireRecordId } from '../../authz/lookups.js';
import {
  assertCan,
  assertContactOwner,
  assertEditableContactFields,
  assertStatusChangeAllowed,
  type ContactField,
} from '../../authz/policy.js';
import type { TxClient } from '../../db/transaction.js';
import { ConflictError, NotFoundError, UnprocessableError } from '../../lib/httpErrors.js';
import { pageMeta, type PageMeta } from '../../lib/listing.js';
import { buildContactListQuery, ENRICHED_COLUMNS, ENRICHED_JOINS } from './contacts.query.js';
import { contactPatchBodyFor, type ContactCreateInput, type ContactListInput, type ContactPatchInput, type ContactStatus } from './contacts.schemas.js';

/**
 * Contacts, as the signed-in actor. Every statement runs in the caller's user transaction, so the
 * RLS policies and the contacts_write_guard trigger apply to all of it; the checks here only make
 * refusals early and readable. A contact the actor cannot see behaves exactly like one that does
 * not exist (404).
 */

export interface Contact {
  id: string;
  /** Null only if the caller may not read the owner (RLS makes that impossible today). */
  ownerId: string | null;
  owner: { id: string; name: string } | null;
  hrName: string;
  company: string;
  phone: string;
  email: string | null;
  interviewMode: string | null;
  hrCount: number;
  transport: string | null;
  internship: boolean;
  address: string | null;
  status: ContactStatus;
  followUpDate: string | null;
  notes: string | null;
  /** The creator's id only when the caller may read the creator (D6); otherwise null. */
  createdBy: string | null;
  creator: HistoryActor;
  createdAt: string;
  updatedAt: string;
  /** Incremented by the database on every update (migration 0008); PATCH must send it back. */
  version: number;
}

export interface ContactPage {
  items: Contact[];
  page: PageMeta;
}

/** Fixed field -> column map. Column names in SQL come ONLY from here, never from input. */
const COLUMN: Readonly<Record<ContactField, string>> = {
  hrName: 'hr_name',
  company: 'company',
  phone: 'phone',
  email: 'email',
  interviewMode: 'interview_mode',
  hrCount: 'hr_count',
  transport: 'transport',
  internship: 'internship',
  address: 'address',
  status: 'status',
  followUpDate: 'follow_up_date',
  notes: 'notes',
};
const FIELDS = Object.keys(COLUMN) as ContactField[];

interface ContactRow {
  id: string; owner_id: string; owner_visible: boolean; owner_name: string | null;
  hr_name: string; company: string; phone: string; email: string | null;
  interview_mode: string | null; hr_count: number; transport: string | null; internship: boolean;
  address: string | null; status: ContactStatus; follow_up_date: string | null; notes: string | null;
  created_by: string | null; creator_visible: boolean; creator_name: string | null; creator_email: string | null;
  creator_role: Role | null; created_at: Date; updated_at: Date; version: number;
}

/** Builds the response from a row read AS THE CALLER: ids appear only for users RLS let them read. */
function toContact(actor: Actor, r: ContactRow): Contact {
  const creator = historyActorLabel(
    actor,
    r.created_by,
    r.creator_visible && r.creator_email !== null && r.creator_role !== null
      ? { name: r.creator_name, email: r.creator_email, role: r.creator_role }
      : null,
  );
  return {
    id: r.id,
    ownerId: r.owner_visible ? r.owner_id : null,
    owner: r.owner_visible ? { id: r.owner_id, name: r.owner_name ?? '' } : null,
    hrName: r.hr_name, company: r.company, phone: r.phone, email: r.email,
    interviewMode: r.interview_mode, hrCount: r.hr_count, transport: r.transport, internship: r.internship,
    address: r.address, status: r.status, followUpDate: r.follow_up_date, notes: r.notes,
    createdBy: creator.kind === 'you' || creator.kind === 'user' ? creator.id : null,
    creator,
    createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
    version: r.version,
  };
}

/** Values for the given fields, in a fixed order, with their columns. */
function columnsAndValues(input: Partial<Record<ContactField, unknown>>): { columns: string[]; values: unknown[] } {
  const columns: string[] = [];
  const values: unknown[] = [];
  for (const f of FIELDS) {
    if (input[f] !== undefined) {
      columns.push(COLUMN[f]);
      values.push(input[f]);
    }
  }
  return { columns, values };
}

export async function listContacts(tx: TxClient, actor: Actor, q: ContactListInput): Promise<ContactPage> {
  assertCan(actor, 'contact.read');
  const { text, values } = buildContactListQuery(q);
  const { rows } = await tx.query<ContactRow & { total: number }>(text, values);
  const total = rows[0]?.total ?? 0;
  return {
    items: rows.filter((r) => r.id !== null).map((r) => toContact(actor, r)),
    page: pageMeta(q.page, q.pageSize, total),
  };
}

export async function getContact(tx: TxClient, actor: Actor, id: string): Promise<Contact> {
  assertCan(actor, 'contact.read');
  const contactId = requireRecordId(id, 'Contact');
  const { rows } = await tx.query<ContactRow>(
    `SELECT ${ENRICHED_COLUMNS} FROM public.contacts c ${ENRICHED_JOINS} WHERE c.id = $1`,
    [contactId],
  );
  const row = rows[0];
  if (row === undefined) throw new NotFoundError('not_found', 'Contact not found');
  return toContact(actor, row);
}

export async function createContact(tx: TxClient, actor: Actor, input: ContactCreateInput): Promise<Contact> {
  assertCan(actor, 'contact.create');
  // Q-3: only an admin may create a contact that is already Blacklisted.
  assertStatusChangeAllowed(actor, null, input.status);
  let ownerId: string;
  if (actor.role === 'member') {
    // C1: a member's contact is always their own; naming anyone else is refused, not rewritten.
    ownerId = input.ownerId?.toLowerCase() ?? actor.userId;
    assertContactOwner(actor, ownerId === actor.userId ? { id: actor.userId, role: 'member', teamId: actor.teamId, isActive: true } : null, 'create');
  } else {
    if (input.ownerId === undefined) throw new UnprocessableError('owner_required', 'Choose the member who will own this contact');
    ownerId = input.ownerId.toLowerCase();
    assertContactOwner(actor, await findVisibleUser(tx, ownerId), 'create');
  }
  const { columns, values } = columnsAndValues(input);
  const placeholders = values.map((_, i) => `$${i + 2}`);
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO public.contacts AS c (owner_id${columns.map((c) => `, ${c}`).join('')})
     VALUES ($1${placeholders.map((p) => `, ${p}`).join('')})
     RETURNING c.id::text AS id`,
    [ownerId, ...values],
  );
  // Re-read through RLS, so the response is enriched exactly as any later read would be.
  return getContact(tx, actor, rows[0]!.id);
}

/** 409 for an edit based on a version that is no longer current (D-3). */
export const VERSION_CONFLICT_MESSAGE =
  'This contact was changed by someone else after you opened it. Reload it to see the latest version, then make your change again.';

/**
 * D-3: optimistic concurrency. The client sends the version it read; the row is locked, and if the
 * version moved on (another edit, a reassignment), nothing is written and the answer is 409
 * version_conflict, so the latest saved data is kept and the client reloads. The UPDATE repeats the
 * version condition, and the database increments the version itself (trg_contacts_version).
 */
export async function updateContact(tx: TxClient, actor: Actor, id: string, patch: ContactPatchInput): Promise<Contact> {
  assertCan(actor, 'contact.update');
  const contactId = requireRecordId(id, 'Contact');
  const { version: expectedVersion, ...changes } = patch;
  const fields = Object.keys(changes).filter((k) => (changes as Record<string, unknown>)[k] !== undefined);
  // C2, enforced here as well as in the schema: a member may change only the permitted fields.
  assertEditableContactFields(actor, fields);
  // ...and the role's own strict schema, so a member's change is validated by the member schema.
  contactPatchBodyFor(actor.role).parse(patch);
  const { columns, values } = columnsAndValues(changes);
  if (columns.length === 0) throw new UnprocessableError('nothing_to_change', 'No field to change');
  // Lock the row as the caller (RLS applies: a contact they cannot see or edit is 404).
  const current = await tx.query<{ status: ContactStatus; version: number }>(
    'SELECT c.status::text AS status, c.version FROM public.contacts c WHERE c.id = $1 FOR UPDATE',
    [contactId],
  );
  const row = current.rows[0];
  if (row === undefined) throw new NotFoundError('not_found', 'Contact not found');
  if (row.version !== expectedVersion) throw new ConflictError('version_conflict', VERSION_CONFLICT_MESSAGE);
  // Q-3: only an admin sets or clears Blacklisted (decided on the locked, current status).
  assertStatusChangeAllowed(actor, row.status, changes.status);
  const sets = columns.map((c, i) => `${c} = $${i + 3}`).join(', ');
  const { rows } = await tx.query<{ id: string }>(
    `UPDATE public.contacts AS c SET ${sets} WHERE c.id = $1 AND c.version = $2 RETURNING c.id::text AS id`,
    [contactId, expectedVersion, ...values],
  );
  if (rows[0] === undefined) throw new ConflictError('version_conflict', VERSION_CONFLICT_MESSAGE);
  return getContact(tx, actor, rows[0].id);
}

export async function reassignContact(tx: TxClient, actor: Actor, id: string, newOwnerId: string): Promise<Contact> {
  assertCan(actor, 'contact.reassign');
  const contactId = requireRecordId(id, 'Contact');
  // The contact must be one the actor can see (for an ED: owned within their team).
  const current = await tx.query<{ owner_id: string }>(
    'SELECT c.owner_id::text AS owner_id FROM public.contacts c WHERE c.id = $1 FOR UPDATE',
    [contactId],
  );
  if (current.rows[0] === undefined) throw new NotFoundError('not_found', 'Contact not found');
  const target = newOwnerId.toLowerCase();
  assertContactOwner(actor, await findVisibleUser(tx, target), 'reassign');
  const { rows } = await tx.query<{ id: string }>(
    'UPDATE public.contacts AS c SET owner_id = $2 WHERE c.id = $1 RETURNING c.id::text AS id',
    [contactId, target],
  );
  if (rows[0] === undefined) throw new NotFoundError('not_found', 'Contact not found');
  return getContact(tx, actor, rows[0].id);
}

// --- History (read-only; rows are written only by the database trigger) -----------------------

/** Kept under its B4 name; the shared C10 label is in authz/labels.ts. */
export type HistoryActor = ActorLabel;

export interface HistoryEntry {
  id: string;
  oldStatus: ContactStatus | null;
  newStatus: ContactStatus;
  note: string | null;
  changedAt: string;
  changedBy: HistoryActor;
}

/** C10 label for a history author or creator (B4 name; delegates to authz/labels.ts). */
export function historyActorLabel(viewer: Actor, changedBy: string | null, visible: VisibleUserFacts): HistoryActor {
  return actorLabel(viewer, changedBy, visible);
}

export async function getContactHistory(tx: TxClient, actor: Actor, id: string): Promise<HistoryEntry[]> {
  assertCan(actor, 'contact.history.read');
  const contact = await getContact(tx, actor, id); // 404 unless visible
  const { rows } = await tx.query<{
    id: string; old_status: ContactStatus | null; new_status: ContactStatus; note: string | null; changed_at: Date;
    changed_by: string | null; u_name: string | null; u_email: string | null; u_role: Role | null;
  }>(
    `SELECT h.id::text AS id, h.old_status::text AS old_status, h.new_status::text AS new_status, h.note,
            h.changed_at, h.changed_by::text AS changed_by, u.name AS u_name, u.email AS u_email, u.role::text AS u_role
       FROM public.status_history h
       LEFT JOIN public.users u ON u.id = h.changed_by
      WHERE h.contact_id = $1
      ORDER BY h.changed_at, h.id`,
    [contact.id],
  );
  return rows.map((r) => ({
    id: r.id,
    oldStatus: r.old_status,
    newStatus: r.new_status,
    note: r.note,
    changedAt: r.changed_at.toISOString(),
    changedBy: historyActorLabel(
      actor,
      r.changed_by,
      r.u_email !== null && r.u_role !== null ? { name: r.u_name, email: r.u_email, role: r.u_role } : null,
    ),
  }));
}
