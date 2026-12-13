import { z } from 'zod';
import type { Actor } from '../../authz/actor.js';
import { requireRecordId } from '../../authz/lookups.js';
import { assertCan } from '../../authz/policy.js';
import type { TxClient } from '../../db/transaction.js';
import { ConflictError, NotFoundError, UnprocessableError } from '../../lib/httpErrors.js';
import { PageMeta, pageMeta, pageParams } from '../../lib/listing.js';
import { CONTACT_STATUSES, type ContactStatus } from './contacts.schemas.js';
import { getContact, VERSION_CONFLICT_MESSAGE, type Contact } from './contacts.service.js';

/**
 * Stage 4, feature 2: contact deletion (migration 0009). A deletion is SOFT: the row, its status
 * history and every reference to it stay; the contact is hidden from everyone (admins included)
 * and its phone and email are free for a new contact (Q-5). Only an admin can list deleted
 * contacts and restore one. Nothing in HRDB deletes a contact permanently: there is no approved
 * retention policy, so the application has no hard delete and hrdb_app has no DELETE privilege.
 *
 * Who (R14): an ED deletes contacts of their own team; an admin any contact; members never. A
 * Blacklisted contact is never deleted (Q-4). A reason is required (Q-50). The client sends the
 * version it read (D-3), so a contact changed since is not deleted by mistake.
 *
 * The change itself is made by public.contact_soft_delete / contact_restore (SECURITY DEFINER,
 * because hrdb_app has no privilege on the deleted_* columns), which repeat every check. The
 * trigger trg_contacts_deletion_audit writes contact.deleted / contact.restored to the audit log.
 */

export const DELETE_REASON = z.string().trim().min(3).max(500)
  .describe('Why the contact is deleted (3 to 500 characters). Kept in the audit log and shown to admins.');

export const ContactDeleteBody = z.strictObject({
  version: z.number().int().min(1).max(2_147_483_647)
    .describe('The `version` of the contact as last read; a changed contact is not deleted (409 `version_conflict`).'),
  reason: DELETE_REASON,
});
export type ContactDeleteInput = z.output<typeof ContactDeleteBody>;

export const ContactDeleteResponse = z.object({ id: z.guid(), deleted: z.literal(true) });

export async function deleteContact(tx: TxClient, actor: Actor, id: string, input: ContactDeleteInput): Promise<{ id: string; deleted: true }> {
  assertCan(actor, 'contact.delete');
  const contactId = requireRecordId(id, 'Contact');
  // Early, readable refusals, read AS THE CALLER (RLS: an ED sees only their team's contacts, so
  // another team's contact is 404 exactly like a missing one). The function checks all of it again.
  const { rows } = await tx.query<{ status: ContactStatus; version: number }>(
    'SELECT c.status::text AS status, c.version FROM public.contacts c WHERE c.id = $1 FOR UPDATE',
    [contactId],
  );
  const row = rows[0];
  if (row === undefined) throw new NotFoundError('not_found', 'Contact not found');
  if (row.version !== input.version) throw new ConflictError('version_conflict', VERSION_CONFLICT_MESSAGE);
  if (row.status === 'Blacklisted') throw new ConflictError('blacklisted_not_deletable', 'A Blacklisted contact cannot be deleted');
  await tx.query('SELECT public.contact_soft_delete($1, $2, $3) AS version', [contactId, input.version, input.reason]);
  return { id: contactId, deleted: true };
}

/** Optional: a request with no body restores to the old owner, as before Stage 7. */
export const ContactRestoreBody = z.preprocess((v) => v ?? {}, z.strictObject({
  ownerId: z.guid().optional()
    .describe('Stage 7: restore the contact to this active member or ED instead of its old owner (required when the old owner is no longer an active member or ED).'),
}));
export type ContactRestoreInput = z.output<typeof ContactRestoreBody>;

/**
 * Q-5: admin only; refused (409 restore_conflict) while an active contact has its phone or email.
 * Stage 7 (migration 0011): a contact is restored only to an active member or ED. When its old owner
 * is not one any more, the restore is refused (409 restore_owner_inactive) unless the admin names a
 * new owner, and then the reassignment and the restore happen in one step (contact_restore(id, owner)),
 * both recorded: the reassignment in the contact's history, the restore in the audit log.
 */
export async function restoreContact(tx: TxClient, actor: Actor, id: string, input?: ContactRestoreInput): Promise<Contact> {
  assertCan(actor, 'contact.restore');
  const contactId = requireRecordId(id, 'Contact');
  const ownerId = input?.ownerId?.toLowerCase();
  if (ownerId === undefined) {
    await tx.query('SELECT public.contact_restore($1) AS version', [contactId]);
  } else {
    const { rows } = await tx.query<{ ok: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM public.users u WHERE u.id = $1 AND u.is_active AND u.role IN ('member', 'ed')) AS ok`,
      [ownerId],
    );
    if (rows[0]?.ok !== true) {
      throw new UnprocessableError('invalid_owner', 'The new owner must be an active member or ED');
    }
    await tx.query('SELECT public.contact_restore($1, $2) AS version', [contactId, ownerId]);
  }
  return getContact(tx, actor, contactId);
}

// --- Deleted contacts (admin, Q-29: a separate view) ----------------------------------------------

export const MAX_DELETED_PAGE_SIZE = 200;
export const DeletedListQuery = z.strictObject({ ...pageParams(MAX_DELETED_PAGE_SIZE, 50) });
export type DeletedListInput = z.output<typeof DeletedListQuery>;

const Person = z.object({ id: z.guid(), label: z.string() }).nullable()
  .describe('null when the user row no longer exists.');
export const DeletedContactResponse = z.object({
  id: z.guid(),
  hrName: z.string(),
  company: z.string(),
  phone: z.string(),
  email: z.string().nullable(),
  status: z.enum(CONTACT_STATUSES),
  owner: Person,
  deletedAt: z.iso.datetime(),
  deletedBy: Person,
  deleteReason: z.string(),
  version: z.number().int().min(1),
});
export const DeletedListResponse = z.object({ items: z.array(DeletedContactResponse), page: PageMeta });
export type DeletedContact = z.output<typeof DeletedContactResponse>;

export async function listDeletedContacts(tx: TxClient, actor: Actor, q: DeletedListInput): Promise<{ items: DeletedContact[]; page: PageMeta }> {
  assertCan(actor, 'contact.restore');
  const { rows } = await tx.query<{
    id: string; hr_name: string; company: string; phone: string; email: string | null; status: ContactStatus;
    owner_id: string; owner_label: string | null; deleted_at: Date; deleted_by: string | null; deleter_label: string | null;
    delete_reason: string; version: number; total: string;
  }>(
    `SELECT d.id::text AS id, d.hr_name, d.company, d.phone, d.email, d.status, d.owner_id::text AS owner_id,
            coalesce(o.name, o.email) AS owner_label, d.deleted_at, d.deleted_by::text AS deleted_by,
            coalesce(b.name, b.email) AS deleter_label, d.delete_reason, d.version, d.total::text AS total
       FROM public.contacts_deleted_list($1, $2) d
       LEFT JOIN public.users o ON o.id = d.owner_id
       LEFT JOIN public.users b ON b.id = d.deleted_by
      ORDER BY d.deleted_at DESC, d.id`,
    [q.pageSize, (q.page - 1) * q.pageSize],
  );
  // An empty page past the end carries no total; ask for the first row's count instead.
  let total = rows[0] === undefined ? 0 : Number(rows[0].total);
  if (rows[0] === undefined && q.page > 1) {
    const first = await tx.query<{ total: string }>('SELECT d.total::text AS total FROM public.contacts_deleted_list(1, 0) d', []);
    total = first.rows[0] === undefined ? 0 : Number(first.rows[0].total);
  }
  return {
    items: rows.map((r) => ({
      id: r.id, hrName: r.hr_name, company: r.company, phone: r.phone, email: r.email, status: r.status,
      owner: r.owner_label === null ? null : { id: r.owner_id, label: r.owner_label },
      deletedAt: r.deleted_at.toISOString(),
      deletedBy: r.deleted_by === null || r.deleter_label === null ? null : { id: r.deleted_by, label: r.deleter_label },
      deleteReason: r.delete_reason,
      version: r.version,
    })),
    page: pageMeta(q.page, q.pageSize, total),
  };
}
