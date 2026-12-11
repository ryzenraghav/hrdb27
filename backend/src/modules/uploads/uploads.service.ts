import { z } from 'zod';
import type { Actor, Role } from '../../authz/actor.js';
import { ActorRef, actorLabel, visibleFacts, type ActorLabel } from '../../authz/labels.js';
import { findVisibleUser, requireRecordId } from '../../authz/lookups.js';
import { assertCan, assertUploadRecipient } from '../../authz/policy.js';
import type { TxClient } from '../../db/transaction.js';
import { NotFoundError } from '../../lib/httpErrors.js';
import { PageMeta, pageMeta, pageParams } from '../../lib/listing.js';

/**
 * Upload RECORDS (who imported a file for whom, and the row counts). Create and read only (C5):
 * there is no update or delete, for anyone, admins included; the database grants none either.
 * uploaded_by and created_at are stamped by the database from the session identity.
 */

export const UploadCreateBody = z
  .strictObject({
    fileName: z.string().trim().min(1).max(255),
    forMemberId: z.uuid(),
    rowsTotal: z.number().int().min(0).max(1_000_000),
    rowsAdded: z.number().int().min(0).max(1_000_000),
    rowsSkipped: z.number().int().min(0).max(1_000_000),
  })
  .refine((v) => v.rowsAdded + v.rowsSkipped <= v.rowsTotal, { error: 'rowsAdded + rowsSkipped must not exceed rowsTotal' });

export type UploadCreateInput = z.output<typeof UploadCreateBody>;

// --- Listing and responses (B5 stage 4) ---------------------------------------------------------

export const MAX_UPLOAD_PAGE_SIZE = 100;

/**
 * Upload history. Filters only narrow what RLS shows the caller (member: uploads for them; ED:
 * uploads for their team, and unaddressed uploads by their team; admin: all). Dates are calendar
 * days in Asia/Kolkata, on the record's created_at.
 */
export const UploadListQuery = z
  .strictObject({
    forMemberId: z.uuid().optional().describe('Only uploads for this recipient. Narrows only.'),
    from: z.iso.date().optional().describe('Recorded on or after this IST calendar day.'),
    to: z.iso.date().optional().describe('Recorded on or before this IST calendar day.'),
    ...pageParams(MAX_UPLOAD_PAGE_SIZE, 50),
  })
  .refine((v) => v.from === undefined || v.to === undefined || v.from <= v.to, { error: 'from must not be after to', path: ['from'] });
export type UploadListInput = z.output<typeof UploadListQuery>;

/**
 * An upload record as any caller may receive it. uploaded_by (who recorded it) and for_member_id
 * (whom it was for) stay distinct. Each is named, with an id, only when the caller may read that
 * user through RLS; otherwise a C10 label with no id. forMember is null when no member was chosen.
 */
export const UploadResponse = z.object({
  id: z.guid(),
  fileName: z.string(),
  rowsTotal: z.number().int().min(0),
  rowsAdded: z.number().int().min(0),
  rowsSkipped: z.number().int().min(0),
  createdAt: z.iso.datetime(),
  uploadedBy: z.guid().nullable(),
  uploader: ActorRef,
  forMemberId: z.guid().nullable(),
  forMember: ActorRef.nullable(),
});
export const UploadListResponse = z.object({ items: z.array(UploadResponse), page: PageMeta });

export interface Upload {
  id: string;
  fileName: string;
  rowsTotal: number;
  rowsAdded: number;
  rowsSkipped: number;
  createdAt: string;
  uploadedBy: string | null;
  uploader: ActorLabel;
  forMemberId: string | null;
  forMember: ActorLabel | null;
}

/** Columns of an upload with its uploader and recipient joined AS THE CALLER (RLS on users). */
const COLUMNS = `x.id::text AS id, x.file_name, x.rows_total, x.rows_added, x.rows_skipped, x.created_at,
  x.uploaded_by::text AS uploaded_by, ub.email AS ub_email, ub.name AS ub_name, ub.role::text AS ub_role,
  x.for_member_id::text AS for_member_id, fm.email AS fm_email, fm.name AS fm_name, fm.role::text AS fm_role`;
const JOINS = `
  LEFT JOIN public.users ub ON ub.id = x.uploaded_by
  LEFT JOIN public.users fm ON fm.id = x.for_member_id`;

interface UploadRow {
  id: string; file_name: string; rows_total: number; rows_added: number; rows_skipped: number; created_at: Date;
  uploaded_by: string | null; ub_email: string | null; ub_name: string | null; ub_role: Role | null;
  for_member_id: string | null; fm_email: string | null; fm_name: string | null; fm_role: Role | null;
}

const idOf = (l: ActorLabel): string | null => (l.kind === 'you' || l.kind === 'user' ? l.id : null);

function toUpload(actor: Actor, r: UploadRow): Upload {
  const uploader = actorLabel(actor, r.uploaded_by, visibleFacts(r.ub_email, r.ub_role, r.ub_name));
  const forMember = r.for_member_id === null ? null : actorLabel(actor, r.for_member_id, visibleFacts(r.fm_email, r.fm_role, r.fm_name));
  return {
    id: r.id, fileName: r.file_name, rowsTotal: r.rows_total, rowsAdded: r.rows_added, rowsSkipped: r.rows_skipped,
    createdAt: r.created_at.toISOString(),
    uploadedBy: idOf(uploader), uploader,
    forMemberId: forMember === null ? null : idOf(forMember), forMember,
  };
}

export async function listUploads(tx: TxClient, actor: Actor, q: UploadListInput): Promise<{ items: Upload[]; page: PageMeta }> {
  assertCan(actor, 'upload.read');
  const values: unknown[] = [];
  const param = (v: unknown): string => {
    values.push(v);
    return `$${values.length}`;
  };
  const where: string[] = [];
  if (q.forMemberId !== undefined) where.push(`x.for_member_id = ${param(q.forMemberId.toLowerCase())}::uuid`);
  if (q.from !== undefined) where.push(`x.created_at >= (${param(q.from)}::date)::timestamp AT TIME ZONE 'Asia/Kolkata'`);
  if (q.to !== undefined) where.push(`x.created_at < (${param(q.to)}::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata'`);
  const limit = param(q.pageSize);
  const offset = param((q.page - 1) * q.pageSize);
  const order = 'x.created_at DESC, x.id ASC';
  // One statement: total and page from the same snapshot; RLS applies to uploads and both joins.
  const { rows } = await tx.query<UploadRow & { total: number }>(
    `WITH filtered AS MATERIALIZED (
       SELECT x.id, x.file_name, x.rows_total, x.rows_added, x.rows_skipped, x.created_at, x.uploaded_by, x.for_member_id
         FROM public.uploads x
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
     )
     SELECT t.total, p.*
       FROM (SELECT count(*)::int AS total FROM filtered) t
       LEFT JOIN LATERAL (
         SELECT ${COLUMNS}, row_number() OVER (ORDER BY ${order}) AS position
           FROM filtered x ${JOINS}
          ORDER BY ${order}
          LIMIT ${limit} OFFSET ${offset}
       ) p ON true
      ORDER BY p.position`,
    values,
  );
  const total = rows[0]?.total ?? 0;
  return { items: rows.filter((r) => r.id !== null).map((r) => toUpload(actor, r)), page: pageMeta(q.page, q.pageSize, total) };
}

export async function getUpload(tx: TxClient, actor: Actor, id: string): Promise<Upload> {
  assertCan(actor, 'upload.read');
  const uploadId = requireRecordId(id, 'Upload');
  const { rows } = await tx.query<UploadRow>(`SELECT ${COLUMNS} FROM public.uploads x ${JOINS} WHERE x.id = $1`, [uploadId]);
  if (rows[0] === undefined) throw new NotFoundError('not_found', 'Upload not found');
  return toUpload(actor, rows[0]);
}

/** Record only (C5): no file is read and no contact is created here. CSV import is a later phase. */
export async function createUpload(tx: TxClient, actor: Actor, input: UploadCreateInput): Promise<Upload> {
  assertCan(actor, 'upload.create');
  const target = input.forMemberId.toLowerCase();
  assertUploadRecipient(actor, await findVisibleUser(tx, target));
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO public.uploads AS x (file_name, for_member_id, rows_total, rows_added, rows_skipped)
     VALUES ($1, $2, $3, $4, $5) RETURNING x.id::text AS id`,
    [input.fileName, target, input.rowsTotal, input.rowsAdded, input.rowsSkipped],
  );
  return getUpload(tx, actor, rows[0]!.id);
}
