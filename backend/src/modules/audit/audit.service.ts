import { z } from 'zod';
import type { Actor } from '../../authz/actor.js';
import { assertCan } from '../../authz/policy.js';
import type { TxClient } from '../../db/transaction.js';
import { PageMeta, pageMeta, pageParams } from '../../lib/listing.js';

/**
 * Stage 4, feature 1: the admin action audit log (migration 0009, table public.audit_log).
 *
 * Who writes it:
 *  - the database's own triggers, for every change to users, teams and the HR pitch, and for
 *    contact deletion and restore. They run whatever path made the change (this API, a script, a
 *    maintenance session), so those events cannot be skipped;
 *  - this module, for the application events the database cannot see as one action (bulk
 *    transfers, handovers, exports, imports, admin replacements). RLS allows each event only to the
 *    roles that may perform it.
 * Who and when are always stamped by the database (trg_audit_log_stamp) from the transaction's
 * signed-in user; hrdb_app has no privilege on actor_id or occurred_at, and none to change or
 * remove a row. Only admins can read it.
 *
 * What goes in: ids, roles, teams, counts, reasons and states. Never passwords, tokens, Google
 * subjects, session data, or a contact's HR details (name, phone, email, address, notes).
 */

/** Application events this module may record (matches audit_log_insert_policy in 0009). */
export type AppAuditEvent =
  | { action: 'contacts.transferred' | 'contacts.handed_over'; entityType: 'transfer' }
  | { action: 'contacts.exported'; entityType: 'export' }
  | { action: 'contacts.imported'; entityType: 'upload' }
  | { action: 'user.admin_replaced'; entityType: 'user' };

/**
 * Inserts one application event in the caller's transaction: it commits or rolls back with the
 * action it records. No RETURNING: only admins may read audit rows, and EDs and members record
 * events too.
 */
export async function recordAuditEvent(
  tx: TxClient,
  event: AppAuditEvent,
  entityId: string | null,
  details: Record<string, unknown>,
): Promise<void> {
  await tx.query(
    'INSERT INTO public.audit_log (action, entity_type, entity_id, details) VALUES ($1, $2, $3, $4::jsonb)',
    [event.action, event.entityType, entityId, JSON.stringify(details)],
  );
}

// --- Reading (admin) ------------------------------------------------------------------------------

export const AUDIT_ENTITY_TYPES = ['user', 'team', 'hr_pitch_section', 'contact', 'transfer', 'export', 'upload'] as const;
export const MAX_AUDIT_PAGE_SIZE = 200;

export const AuditListQuery = z
  .strictObject({
    action: z.string().regex(/^[a-z_]{1,40}\.[a-z_]{1,40}$/).optional().describe('Exact action, e.g. `contact.deleted`.'),
    entityType: z.enum(AUDIT_ENTITY_TYPES).optional(),
    entityId: z.uuid().optional(),
    actorId: z.uuid().optional().describe('Only events by this user.'),
    from: z.iso.date().optional().describe('On or after this IST calendar day.'),
    to: z.iso.date().optional().describe('On or before this IST calendar day.'),
    ...pageParams(MAX_AUDIT_PAGE_SIZE, 50),
  })
  .refine((v) => v.from === undefined || v.to === undefined || v.from <= v.to, { error: 'from must not be after to', path: ['from'] });
export type AuditListInput = z.output<typeof AuditListQuery>;

const JsonObject = z.record(z.string(), z.unknown());
export const AuditEventResponse = z.object({
  id: z.string().describe('Increasing; later events have larger ids.'),
  occurredAt: z.iso.datetime(),
  actor: z.object({
    kind: z.enum(['user', 'system']),
    id: z.guid().nullable(),
    label: z.string().describe('The user\'s name or email, "Former user" if the row is gone, or the system actor.'),
  }),
  action: z.string(),
  entityType: z.enum(AUDIT_ENTITY_TYPES),
  entityId: z.guid().nullable(),
  before: JsonObject.nullable(),
  after: JsonObject.nullable(),
  details: JsonObject.nullable(),
});
export const AuditListResponse = z.object({ items: z.array(AuditEventResponse), page: PageMeta });
export type AuditEvent = z.output<typeof AuditEventResponse>;

interface AuditRow {
  id: string; occurred_at: Date; actor_id: string | null; system_actor: string | null;
  actor_name: string | null; actor_email: string | null;
  action: string; entity_type: (typeof AUDIT_ENTITY_TYPES)[number]; entity_id: string | null;
  before: Record<string, unknown> | null; after: Record<string, unknown> | null; details: Record<string, unknown> | null;
}

export async function listAuditEvents(tx: TxClient, actor: Actor, q: AuditListInput): Promise<{ items: AuditEvent[]; page: PageMeta }> {
  assertCan(actor, 'audit.read');
  const values: unknown[] = [];
  const param = (v: unknown): string => {
    values.push(v);
    return `$${values.length}`;
  };
  const where: string[] = [];
  if (q.action !== undefined) where.push(`a.action = ${param(q.action)}`);
  if (q.entityType !== undefined) where.push(`a.entity_type = ${param(q.entityType)}`);
  if (q.entityId !== undefined) where.push(`a.entity_id = ${param(q.entityId.toLowerCase())}::uuid`);
  if (q.actorId !== undefined) where.push(`a.actor_id = ${param(q.actorId.toLowerCase())}::uuid`);
  if (q.from !== undefined) where.push(`a.occurred_at >= (${param(q.from)}::date)::timestamp AT TIME ZONE 'Asia/Kolkata'`);
  if (q.to !== undefined) where.push(`a.occurred_at < (${param(q.to)}::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata'`);
  const limit = param(q.pageSize);
  const offset = param((q.page - 1) * q.pageSize);
  // RLS: only an admin reads any row; a non-admin would get an empty page, but is refused above.
  const { rows } = await tx.query<AuditRow & { total: number }>(
    `WITH filtered AS MATERIALIZED (
       SELECT a.* FROM public.audit_log a ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
     )
     SELECT t.total, p.*
       FROM (SELECT count(*)::int AS total FROM filtered) t
       LEFT JOIN LATERAL (
         SELECT a.id::text AS id, a.occurred_at, a.actor_id::text AS actor_id, a.system_actor,
                u.name AS actor_name, u.email AS actor_email,
                a.action, a.entity_type, a.entity_id::text AS entity_id, a.before, a.after, a.details
           FROM filtered a LEFT JOIN public.users u ON u.id = a.actor_id
          ORDER BY a.occurred_at DESC, a.id DESC
          LIMIT ${limit} OFFSET ${offset}
       ) p ON true
      ORDER BY p.occurred_at DESC, p.id DESC`,
    values,
  );
  const total = rows[0]?.total ?? 0;
  return {
    items: rows.filter((r) => r.id !== null).map((r) => ({
      id: r.id,
      occurredAt: r.occurred_at.toISOString(),
      actor: r.actor_id !== null
        ? { kind: 'user' as const, id: r.actor_id, label: r.actor_name ?? r.actor_email ?? 'Former user' }
        : { kind: 'system' as const, id: null, label: r.system_actor ?? 'system' },
      action: r.action,
      entityType: r.entity_type,
      entityId: r.entity_id,
      before: r.before,
      after: r.after,
      details: r.details,
    })),
    page: pageMeta(q.page, q.pageSize, total),
  };
}
