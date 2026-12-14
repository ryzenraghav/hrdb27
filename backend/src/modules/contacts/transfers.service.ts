import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Actor } from '../../authz/actor.js';
import { findVisibleUser } from '../../authz/lookups.js';
import { assertCan, assertContactOwner } from '../../authz/policy.js';
import type { TxClient } from '../../db/transaction.js';
import { ConflictError, NotFoundError, UnprocessableError } from '../../lib/httpErrors.js';
import { recordAuditEvent } from '../audit/audit.service.js';
import { ownedContactCounts, updateUser } from '../users/users.service.js';
import { CONTACT_STATUSES, type ContactStatus } from './contacts.schemas.js';

/**
 * Stage 4, feature 3: bulk transfers and handover (TRANSFER_FLOW.md; no schema change).
 *
 *  - kind 'selected': chosen contacts go to one new owner. ED: within their own team, to an active
 *    member (C3); admin: across teams, to an active member or ED.
 *  - kind 'handover' (admin, Q-15): ALL of one person's contacts go to one new owner, optionally
 *    deactivating the person in the same transaction. Stage 6 (needs migration 0010): the commit
 *    locks the person's user row first, moves their soft-deleted contacts too, and refuses the
 *    whole handover if any contact is still theirs afterwards, so a successful handover never
 *    leaves a contact with a deactivated owner. Q-15 (migration 0013): a person who owns ONLY
 *    soft-deleted contacts can be handed over too (`deletedCount`), so nobody is left both
 *    impossible to deactivate (409 owner_has_contacts) and impossible to hand over.
 *
 * Two steps. The preview (read-only) validates everything and returns the affected contacts and a
 * token: a hash of exactly which contacts, at which versions, from whom and to whom. The commit
 * locks the contacts (in id order, so two transfers cannot deadlock), recomputes the token, and
 * refuses the WHOLE operation (409 transfer_stale) if anything changed since the preview (Q-14b):
 * an edit, a reassignment, a deletion, or (for a handover) a contact added or removed. Every
 * validation failure rolls the whole transaction back: either every contact moves or none does.
 *
 * Status and follow-up stay as they are (Q-14). Each moved contact gets a status_history row from
 * the existing trigger ("Reassigned from ... to ..."); the operation as a whole is one audit event
 * with the reason, the counts, the team of each previous owner at that moment (Q-49) and the ids.
 * A reason is required for a handover and for any move across teams (Q-13).
 */

export const MAX_TRANSFER_CONTACTS = 2000;

const REASON = z.string().trim().min(3).max(500);

const SelectedPreview = z.strictObject({
  kind: z.literal('selected'),
  contactIds: z.array(z.uuid()).min(1).max(MAX_TRANSFER_CONTACTS)
    .refine((ids) => new Set(ids.map((i) => i.toLowerCase())).size === ids.length, { error: 'contactIds must not repeat' }),
  toOwnerId: z.uuid(),
});
const HandoverPreview = z.strictObject({
  kind: z.literal('handover'),
  fromOwnerId: z.uuid(),
  toOwnerId: z.uuid(),
});
export const TransferPreviewBody = z.discriminatedUnion('kind', [SelectedPreview, HandoverPreview]);
export type TransferPreviewInput = z.output<typeof TransferPreviewBody>;

const TOKEN = z.string().regex(/^[0-9a-f]{64}$/).describe('The `token` from the preview of exactly this transfer.');
export const TransferCommitBody = z.discriminatedUnion('kind', [
  SelectedPreview.extend({ token: TOKEN, reason: REASON.optional() }),
  HandoverPreview.extend({
    token: TOKEN,
    reason: REASON,
    deactivateFrom: z.boolean().default(false).describe('Q-15: also deactivate the previous owner, in the same transaction.'),
  }),
]);
export type TransferCommitInput = z.output<typeof TransferCommitBody>;

const Person = z.object({ id: z.guid(), name: z.string(), teamId: z.guid().nullable(), teamName: z.string().nullable() });
export const TransferPreviewResponse = z.object({
  kind: z.enum(['selected', 'handover']),
  to: Person,
  from: Person.nullable().describe('Handover only.'),
  count: z.number().int().min(0),
  deletedCount: z.number().int().min(0).describe('Handover only: soft-deleted contacts that also move (counted from migration 0013; 0 before it and for a selected transfer).'),
  crossTeam: z.boolean().describe('Some contact moves to another team.'),
  reasonRequired: z.boolean(),
  contacts: z.array(z.object({
    id: z.guid(),
    hrName: z.string(),
    company: z.string(),
    status: z.enum(CONTACT_STATUSES),
    owner: z.object({ id: z.guid(), name: z.string() }).nullable(),
    teamName: z.string().nullable(),
    version: z.number().int().min(1),
  })),
  token: z.string(),
});
export type TransferPreview = z.output<typeof TransferPreviewResponse>;

export const TransferCommitResponse = z.object({
  transferId: z.guid(),
  count: z.number().int().min(0).describe('Contacts moved that are not deleted (0 when a handover moves only deleted ones).'),
  deletedCount: z.number().int().min(0).describe('Soft-deleted contacts moved by a handover.'),
  toOwnerId: z.guid(),
  fromDeactivated: z.boolean(),
});

interface Row {
  id: string; version: number; owner_id: string; owner_name: string | null; owner_email: string | null;
  owner_team_id: string | null; team_name: string | null; status: ContactStatus; hr_name: string; company: string;
}
interface PersonFacts { id: string; name: string; teamId: string | null; teamName: string | null }

function tokenOf(kind: string, from: string | null, to: string, rows: readonly Row[], deleted: number): string {
  const h = createHash('sha256');
  h.update(JSON.stringify({ kind, from, to, deleted, contacts: rows.map((r) => `${r.id}:${r.version}:${r.owner_id}`) }));
  return h.digest('hex');
}

async function person(tx: TxClient, id: string): Promise<PersonFacts | null> {
  const { rows } = await tx.query<{ id: string; name: string | null; email: string; team_id: string | null; team_name: string | null }>(
    `SELECT u.id::text AS id, u.name, u.email, u.team_id::text AS team_id, t.name AS team_name
       FROM public.users u LEFT JOIN public.teams t ON t.id = u.team_id WHERE u.id = $1`,
    [id],
  );
  const r = rows[0];
  return r === undefined ? null : { id: r.id, name: r.name ?? r.email, teamId: r.team_id, teamName: r.team_name };
}

/** Validates the request AS THE CALLER (RLS) and reads the affected contacts in id order. */
async function resolve(tx: TxClient, actor: Actor, input: TransferPreviewInput, lock: boolean) {
  assertCan(actor, 'contact.transfer');
  if (input.kind === 'handover') assertCan(actor, 'contact.handover');
  const toId = input.toOwnerId.toLowerCase();
  // C3: who may receive (ED: an active member of their own team; admin: an active member or ED).
  assertContactOwner(actor, await findVisibleUser(tx, toId), 'reassign');
  const to = await person(tx, toId);
  if (to === null) throw new UnprocessableError('invalid_owner', 'The new owner must be an active member');

  const columns = `c.id::text AS id, c.version, c.owner_id::text AS owner_id, o.name AS owner_name, o.email AS owner_email,
    o.team_id::text AS owner_team_id, t.name AS team_name, c.status::text AS status, c.hr_name, c.company`;
  const joins = 'LEFT JOIN public.users o ON o.id = c.owner_id LEFT JOIN public.teams t ON t.id = o.team_id';
  const forUpdate = lock ? 'FOR UPDATE OF c' : '';
  let rows: Row[];
  let from: PersonFacts | null = null;
  let deletedCount = 0;
  if (input.kind === 'selected') {
    const ids = input.contactIds.map((i) => i.toLowerCase());
    ({ rows } = await tx.query<Row>(
      `SELECT ${columns} FROM public.contacts c ${joins} WHERE c.id = ANY($1::uuid[]) ORDER BY c.id ${forUpdate}`,
      [ids],
    ));
    // Every selection must be valid: one the caller cannot see (or that was deleted) refuses all.
    if (rows.length !== ids.length) {
      throw new NotFoundError('contacts_not_found', `${ids.length - rows.length} of the selected contacts were not found or are no longer available to you`);
    }
    if (rows.some((r) => r.owner_id === toId)) {
      throw new UnprocessableError('already_owner', 'Some selected contacts already belong to the new owner; deselect them');
    }
  } else {
    const fromId = input.fromOwnerId.toLowerCase();
    if (fromId === toId) throw new UnprocessableError('same_owner', 'Choose a different person to hand the contacts over to');
    from = await person(tx, fromId);
    if (from === null) throw new NotFoundError('not_found', 'User not found');
    if (lock) {
      // Stage 6 (F-07): lock the previous owner's row BEFORE their contacts. While it is held, no
      // contact can be created for or given to them (migration 0010's trigger waits for this row,
      // then refuses an owner who has meanwhile been deactivated), so the set read below is final.
      await tx.query('SELECT 1 FROM public.users u WHERE u.id = $1 FOR UPDATE', [fromId]);
    }
    ({ rows } = await tx.query<Row>(
      `SELECT ${columns} FROM public.contacts c ${joins} WHERE c.owner_id = $1 ORDER BY c.id ${forUpdate}`,
      [fromId],
    ));
    // Q-15: their soft-deleted contacts move too; from migration 0013 they can be counted (before it,
    // 0010's contacts_handover_deleted still moves them at commit, uncounted).
    deletedCount = (await ownedContactCounts(tx, fromId)).deleted ?? 0;
    if (rows.length === 0 && deletedCount === 0) throw new UnprocessableError('nothing_to_transfer', 'This person owns no contacts');
    if (rows.length > MAX_TRANSFER_CONTACTS) {
      throw new UnprocessableError('too_many_contacts', `A handover moves at most ${MAX_TRANSFER_CONTACTS} contacts at a time`);
    }
  }
  const crossTeam = rows.some((r) => r.owner_team_id !== to.teamId);
  return { to, from, rows, deletedCount, crossTeam, reasonRequired: input.kind === 'handover' || crossTeam };
}

export async function previewTransfer(tx: TxClient, actor: Actor, input: TransferPreviewInput): Promise<TransferPreview> {
  const r = await resolve(tx, actor, input, false);
  return {
    kind: input.kind,
    to: r.to,
    from: r.from,
    count: r.rows.length,
    deletedCount: r.deletedCount,
    crossTeam: r.crossTeam,
    reasonRequired: r.reasonRequired,
    contacts: r.rows.map((c) => ({
      id: c.id, hrName: c.hr_name, company: c.company, status: c.status,
      owner: { id: c.owner_id, name: c.owner_name ?? c.owner_email ?? '' }, teamName: c.team_name, version: c.version,
    })),
    token: tokenOf(input.kind, r.from?.id ?? null, r.to.id, r.rows, r.deletedCount),
  };
}

export async function commitTransfer(
  tx: TxClient, actor: Actor, input: TransferCommitInput,
): Promise<{ transferId: string; count: number; deletedCount: number; toOwnerId: string; fromDeactivated: boolean }> {
  const r = await resolve(tx, actor, input, true);
  if (tokenOf(input.kind, r.from?.id ?? null, r.to.id, r.rows, r.deletedCount) !== input.token) {
    throw new ConflictError('transfer_stale',
      'Some of these contacts changed since the preview (edited, moved, added or removed). Nothing was transferred; preview again.');
  }
  if (r.reasonRequired && input.reason === undefined) {
    throw new UnprocessableError('reason_required', 'A reason is required for a handover and for moving contacts to another team');
  }
  const ids = r.rows.map((c) => c.id);
  const moved = await tx.query<{ id: string }>(
    'UPDATE public.contacts AS c SET owner_id = $2 WHERE c.id = ANY($1::uuid[]) RETURNING c.id::text AS id',
    [ids, r.to.id],
  );
  // The rows are locked, so this cannot differ; if it ever does, refuse rather than half-transfer.
  if (moved.rowCount !== ids.length) throw new ConflictError('transfer_stale', 'Nothing was transferred; preview again.');

  let deletedMoved = 0;
  if (input.kind === 'handover' && r.from !== null) {
    // Stage 6 (F-07): a handover takes ALL of the person's contacts, including soft-deleted ones
    // (hidden by RLS, moved by migration 0010's function), so a later restore goes to the new
    // owner and never to someone deactivated here.
    const d = await tx.query<{ moved: number }>('SELECT public.contacts_handover_deleted($1, $2) AS moved', [r.from.id, r.to.id]);
    deletedMoved = d.rows[0]?.moved ?? 0;
    // Nothing may be left behind (e.g. a contact restored while this ran): refuse the whole handover.
    // From 0013 deleted ones are counted too.
    const left = await ownedContactCounts(tx, r.from.id);
    if (left.active + (left.deleted ?? 0) !== 0) {
      throw new ConflictError('transfer_stale',
        'Some of these contacts changed since the preview (edited, moved, added or removed). Nothing was transferred; preview again.');
    }
  }

  // Q-49: the team of each previous owner at this moment, with how many contacts came from it.
  const fromTeams: Record<string, number> = {};
  for (const c of r.rows) {
    const key = c.owner_team_id ?? 'none';
    fromTeams[key] = (fromTeams[key] ?? 0) + 1;
  }
  const transferId = randomUUID();
  let fromDeactivated = false;
  if (input.kind === 'handover' && input.deactivateFrom && r.from !== null) {
    // Same rules as any deactivation (C4: a team's ED is locked; Q-18: admins only by replacement;
    // you cannot deactivate yourself). If refused, the whole transfer rolls back with it.
    await updateUser(tx, actor, r.from.id, { isActive: false });
    fromDeactivated = true;
  }
  await recordAuditEvent(
    tx,
    input.kind === 'handover'
      ? { action: 'contacts.handed_over', entityType: 'transfer' }
      : { action: 'contacts.transferred', entityType: 'transfer' },
    transferId,
    {
      kind: input.kind,
      reason: input.reason ?? null,
      count: ids.length,
      to_owner_id: r.to.id,
      to_team_id: r.to.teamId,
      from_owner_id: r.from?.id ?? null,
      from_owner_team_id: r.from?.teamId ?? null,
      from_owner_deactivated: fromDeactivated,
      deleted_contacts_moved: deletedMoved,
      from_teams: fromTeams,
      cross_team: r.crossTeam,
      contact_ids: ids,
    },
  );
  return { transferId, count: ids.length, deletedCount: deletedMoved, toOwnerId: r.to.id, fromDeactivated };
}
